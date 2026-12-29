import {
  asksAboutPurchaseCandidate,
  sameAvailabilityQuantity,
  totalAvailabilityDemand,
} from '@app/availability-contracts/current-availability-values';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Match, Option, Predicate, Schema } from 'effect';

import type { AvailabilityConsumerRequest } from '../../shared/domain/availability-consumer-contract.ts';
import type {
  AvailabilityConsumerOwner,
  AvailabilityConsumerResolvedRequest,
} from '../../shared/domain/availability-consumer-owner-port.ts';
import type { AvailabilityMaterialEvidence } from '../../shared/domain/availability-currentness.ts';
import type { AvailabilityOwnerVerificationRequest } from '../../shared/domain/availability-currentness-owner-port.ts';
import { AvailabilityOwnerQualificationSchema } from '../../shared/domain/availability-decision.ts';
import type { AvailabilityEvaluationInput } from '../../shared/domain/availability-decision.ts';
import type { AvailabilityAssortmentOwner } from '../../shared/domain/availability-assortment-owner.ts';
import type {
  AvailabilityCatalogOwner,
  AvailabilityExactSelectionMeaning,
} from '../../shared/domain/availability-catalog-owner.ts';
import type { AvailabilityAttestationRequest } from '../../shared/domain/availability-owner-attestation.ts';
import type { AvailabilityPurchasingContextOwner } from '../../shared/domain/availability-purchasing-context-owner.ts';
import { AvailabilityOwnerEvidenceUnavailable } from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import { AvailabilityStockInputSchema } from '../../shared/domain/availability-source-authority.ts';
import { AvailabilitySubjectSchema } from '../../shared/domain/availability-subject.ts';
import type { AvailabilitySubject, AvailabilityUseBoundary } from '../../shared/domain/availability-subject.ts';
import { qualifyAvailabilityPositions } from '../domain/availability-reusable-quantity.ts';
import type {
  AvailabilityInventoryQuestion,
  AvailabilityInventorySnapshot,
  AvailabilityPreviousCompleteness,
  AvailabilitySharingContext,
} from './availability-inventory-evidence.service.ts';
import type { AvailabilitySetRounds } from './availability-set-rounds.ts';

type ConsumerOwner = typeof AvailabilityConsumerOwner.Service;

/** What is specific to one governed execution. */
export interface AvailabilityOwnerExecution {
  readonly assortment: AvailabilityAssortmentOwner;
  readonly catalog: AvailabilityCatalogOwner;
  /** The Inventory Customer Configuration of the trusted Tenant, from deployment settings. */
  readonly customerConfigurationId: Option.Option<string>;
  /** Inventory's evidence about one item, read anew for every question. */
  readonly inventoryEvidence: (
    question: AvailabilityInventoryQuestion,
  ) => Effect.Effect<AvailabilityInventorySnapshot, AvailabilityOwnerFailure>;
  readonly purchasingContext: AvailabilityPurchasingContextOwner;
  readonly scope: OperationalScope;
  /** Attests the owners at once: each of them answers the items of a set together. */
  readonly sideBySide: AvailabilitySetRounds['sideBySide'];
}

const unresolved = (reason: string, cause?: unknown) => {
  const failure = new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const sameStockInput = Schema.toEquivalence(AvailabilityStockInputSchema);
const sameAuthority = Schema.toEquivalence(AvailabilityOwnerQualificationSchema.fields.selectedBackendAuthority);
const invalid = (reason: string) => ({ _tag: 'INVALID' as const, reason });
const samePositions = Schema.toEquivalence(AvailabilityOwnerQualificationSchema.fields.positions);

const stockInputOf = (snapshot: AvailabilityInventorySnapshot): AvailabilityEvaluationInput['stockInput'] => ({
  authorityPath: 'INVENTORY_PUBLIC_BOUNDARY',
  fallbackApplied: false,
  positions: snapshot.positions.map(({ evidence }) => evidence),
  selectedBackendConfiguration: snapshot.configuration,
});

const setProofOf = ({ set }: AvailabilityInventorySnapshot): AvailabilityEvaluationInput['ownerQualification']['set'] =>
  set === undefined
    ? { _tag: 'UNPROVEN' }
    : { _tag: 'COMPLETE', evidence: set.completeness, predicateRef: set.completeness.scope.predicateRef };

/**
 * Inventory's sharing rule is evaluated for the Commerce-verified context only. A context Inventory cannot express
 * (another Channel, or no verified storefront) is passed on as unverifiable, so no Position counts as shared.
 */
const sharingContext = (subject: AvailabilitySubject, customerConfigurationId: string): AvailabilitySharingContext => {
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

const evaluationInput = (
  snapshot: AvailabilityInventorySnapshot,
  subject: AvailabilitySubject,
  useBoundary: AvailabilityUseBoundary,
): AvailabilityEvaluationInput => {
  const stockInput = stockInputOf(snapshot);
  return {
    ownerQualification: {
      currentness: 'CURRENT',
      positions: qualifyAvailabilityPositions(snapshot.positions, subject.quantity.amount),
      selectedBackendAuthority: { _tag: 'PROVEN', configuration: snapshot.configuration },
      set: setProofOf(snapshot),
      stockInput,
      subject,
      useBoundary,
    },
    // The currentness service resolves the Launch policy again before it asks for verification.
    policy: {
      kind: 'LAUNCH_EXACT_QUANTITY',
      owner: 'AVAILABILITY',
      revisionRef: 'LAUNCH_EXACT_QUANTITY_V1',
      subject,
      useBoundary,
    },
    stockInput,
    subject,
    useBoundary,
  };
};

const inventoryEvidence = (
  snapshot: AvailabilityInventorySnapshot,
  completeness: AvailabilityPreviousCompleteness,
  useBoundary: AvailabilityUseBoundary,
): AvailabilityMaterialEvidence => {
  const { configuration, positions } = snapshot;
  const observedAt = DateTime.formatIso(completeness.observedAt);
  const evidence = {
    businessAt: observedAt,
    contractRef: 'commerce.inventory.api.current-relevant-stock-position-set@1',
    evidenceRef: completeness.ownerRevision,
    invalidationConditions: [
      'SELECTED_INVENTORY_BACKEND_CHANGED',
      'STOCK_POSITION_SET_CHANGED',
      'STOCK_EVIDENCE_CHANGED',
      'STOCK_SHARING_ELIGIBILITY_CHANGED',
    ],
    observedAt,
    owner: 'INVENTORY' as const,
    sourceRevisionRefs: [
      completeness.ownerRevision,
      `inventory-backend-configuration:${configuration.configurationId}:${configuration.revision}`,
      ...positions.map(
        ({ evidence: { position } }) => `stock-position:${position.ref.resourceId}:${position.revision}`,
      ),
    ],
    validFrom: useBoundary.requiredAt,
  };
  const boundary = completeness.nextApplicabilityBoundary;
  return boundary === undefined ? evidence : { ...evidence, validUntil: DateTime.formatIso(boundary) };
};

const policyEvidence = (
  { policy }: AvailabilityEvaluationInput,
  { requiredAt }: AvailabilityUseBoundary,
): AvailabilityMaterialEvidence => ({
  businessAt: requiredAt,
  contractRef: 'commerce.availability.launch-promise-policy@1',
  evidenceRef: policy.revisionRef,
  invalidationConditions: ['LAUNCH_PROMISE_POLICY_CHANGED'],
  observedAt: requiredAt,
  owner: 'AVAILABILITY_POLICY',
  sourceRevisionRefs: [policy.revisionRef],
  validFrom: requiredAt,
});

/**
 * The consumer owner of one governed execution: the trusted scope, the published owner reads and nothing retained.
 * Every use reads Current facts again, so an earlier result never authorizes a later one.
 */
export const availabilityConsumerOwnerService = ({
  assortment,
  catalog,
  customerConfigurationId,
  inventoryEvidence: readInventory,
  purchasingContext: context,
  scope,
  sideBySide,
}: AvailabilityOwnerExecution) => {
  const collect = Effect.fn('AvailabilityConsumerOwner.collect')(function* collect(
    subject: AvailabilitySubject,
    verification?: {
      readonly exactSelectionMeaning: AvailabilityExactSelectionMeaning;
      readonly previousCompleteness: AvailabilityPreviousCompleteness;
    },
  ) {
    if (Option.isNone(customerConfigurationId)) {
      return yield* new AvailabilityOwnerEvidenceUnavailable({ owner: 'INVENTORY' });
    }
    const exactSelectionMeaning =
      verification === undefined ? yield* catalog.resolveStockMeaning({ subject }) : verification.exactSelectionMeaning;
    const question = {
      customerConfigurationId: customerConfigurationId.value,
      demandOccurrenceId: `availability:${scope.correlationId}`.slice(0, 300),
      exactSelectionMeaning,
      sharingContext: sharingContext(subject, customerConfigurationId.value),
      subject,
    };
    return yield* readInventory(
      verification === undefined ? question : { ...question, previousCompleteness: verification.previousCompleteness },
    );
  });

  const resolve = Effect.fn('AvailabilityConsumerOwner.resolve')(function* resolve(
    input: AvailabilityConsumerRequest,
  ): Effect.fn.Return<AvailabilityConsumerResolvedRequest, ReadHandlerUnavailable> {
    if (input.previousResultRef !== undefined) {
      return yield* unresolved('Availability retains no earlier result; ask for a new decision');
    }
    if (input.selection.productRef.tenantId !== scope.tenantId || input.quantity.unitRef.tenantId !== scope.tenantId) {
      return yield* unresolved('The requested Selection is outside the trusted Tenant');
    }
    // A purchase candidate use (Cart preparation, or the checkout submission of the candidate) asks about the whole of
    // one exact Selection: its quantity is the exact sum of the independent occurrences, and no other use may carry
    // occurrences or Cart evidence.
    const preparing = asksAboutPurchaseCandidate(input);
    const demand = input.demand === undefined ? Option.none() : totalAvailabilityDemand(input.demand);
    if (
      preparing
        ? Option.isNone(demand) ||
          input.assortmentEvidenceRef === undefined ||
          !sameAvailabilityQuantity(demand.value, input.quantity)
        : input.demand !== undefined || input.assortmentEvidenceRef !== undefined
    ) {
      return yield* unresolved('The requested quantity is not the exact sum of the purchase demand');
    }
    const purchasingContext = yield* context
      .resolve({ contextResolutionRef: input.contextResolutionRef, scope })
      .pipe(Effect.mapError((cause) => unresolved('The Commerce Purchasing Context cannot be verified', cause)));
    const storefront = purchasingContext.dimensions?.storefrontRef;
    if (scope.trustedStorefrontId !== undefined && storefront !== scope.trustedStorefrontId) {
      return yield* unresolved('The Commerce Purchasing Context belongs to another storefront');
    }
    const subject = yield* Schema.decodeUnknownEffect(Schema.toType(AvailabilitySubjectSchema))({
      purchasingContext,
      quantity: input.quantity,
      selection: input.selection,
    }).pipe(Effect.mapError((cause) => unresolved('The exact purchase subject cannot be established', cause)));
    const requiredAt = purchasingContext.contextVerification.request.operationTime;
    return {
      evaluatedAt: requiredAt,
      representedInBundle: input.representedInBundle,
      subject,
      useBoundary: { kind: input.requestedUse, requiredAt },
    };
  });

  /** Inventory revalidates the retained completeness proof, and every fact it covered is read again. */
  const verifyInventory = Effect.fn('AvailabilityConsumerOwner.verifyInventory')(function* verifyInventory(
    { evidence, subject, useBoundary }: AvailabilityOwnerVerificationRequest,
    completeness: AvailabilityPreviousCompleteness,
    exactSelectionMeaning: AvailabilityExactSelectionMeaning,
    attested: readonly AvailabilityMaterialEvidence[],
  ) {
    const snapshot = yield* collect(subject, { exactSelectionMeaning, previousCompleteness: completeness });
    if (snapshot.set?.previousProof !== 'CURRENT') {
      return invalid('STOCK_POSITION_SET_CHANGED');
    }
    const current = evaluationInput(snapshot, subject, useBoundary);
    if (
      !sameStockInput(current.stockInput, evidence.stockInput) ||
      !samePositions(current.ownerQualification.positions, evidence.ownerQualification.positions) ||
      !sameAuthority(
        current.ownerQualification.selectedBackendAuthority,
        evidence.ownerQualification.selectedBackendAuthority,
      )
    ) {
      return invalid('STOCK_EVIDENCE_CHANGED');
    }
    return {
      _tag: 'VALID' as const,
      coherence: 'OWNER_VERIFIED_COHERENT' as const,
      evidence,
      materialEvidence: [
        ...attested,
        inventoryEvidence(snapshot, snapshot.set.completeness, useBoundary),
        policyEvidence(evidence, useBoundary),
      ],
      subject,
      useBoundary,
    };
  });

  const verifyComplete = Effect.fn('AvailabilityConsumerOwner.verifyComplete')(function* verifyComplete(
    input: AvailabilityOwnerVerificationRequest,
    completeness: AvailabilityPreviousCompleteness,
  ) {
    const question: AvailabilityAttestationRequest = { scope, subject: input.subject, useBoundary: input.useBoundary };
    const [[contextAnswer, assortmentAnswer], catalogAnswer] = yield* sideBySide(
      sideBySide(context.attest(question), assortment.attest(question)),
      catalog.attest(question),
    );
    if (Predicate.isTagged(contextAnswer, 'NOT_CURRENT')) {
      return invalid(contextAnswer.reason);
    }
    if (Predicate.isTagged(catalogAnswer, 'NOT_CURRENT')) {
      return invalid(catalogAnswer.reason);
    }
    if (Predicate.isTagged(assortmentAnswer, 'NOT_CURRENT')) {
      return invalid(assortmentAnswer.reason);
    }
    const { exactSelectionMeaning, materialEvidence } = catalogAnswer;
    if (materialEvidence.owner !== 'CATALOG' || materialEvidence.evidenceRef !== exactSelectionMeaning.id) {
      return invalid('CATALOG_EVIDENCE_MISMATCH');
    }
    return yield* verifyInventory(input, completeness, exactSelectionMeaning, [
      contextAnswer.materialEvidence,
      materialEvidence,
      assortmentAnswer.materialEvidence,
    ]);
  });

  const verify = (input: AvailabilityOwnerVerificationRequest) =>
    Match.value(input.evidence.ownerQualification.set).pipe(
      Match.tag('COMPLETE', ({ evidence }) => verifyComplete(input, evidence)),
      Match.tag('UNPROVEN', () => Effect.succeed({ _tag: 'UNPROVEN' as const, reason: 'STOCK_POSITION_SET_UNPROVEN' })),
      Match.exhaustive,
    );

  return {
    readCurrent: ({ subject, useBoundary }) =>
      collect(subject).pipe(Effect.map((snapshot) => evaluationInput(snapshot, subject, useBoundary))),
    resolve,
    verify,
  } satisfies ConsumerOwner;
};
