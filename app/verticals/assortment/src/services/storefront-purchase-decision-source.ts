import { StorefrontVisibilityProductIdSchema } from '@app/assortment-storefront-contracts/storefront-visibility';
import type {
  StorefrontPurchaseEligibilityRequest,
  StorefrontPurchaseEligibilityResponse,
} from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import { selectionStockMeaningOperation } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { ReadServiceFactory } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { DateTime, Effect, Option, Result, Schema } from 'effect';

import {
  AssortmentCatalogSelectionSchema,
  AssortmentGovernedDecisionSchema,
  AssortmentGuestPurchaseContextSchema,
  AssortmentPurchaseRequestSchema,
} from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentCatalogSelection,
  AssortmentGovernedDecision,
  AssortmentGuestPurchaseContext,
  AssortmentPurchaseRequest,
  AssortmentTrustedCommerceContext,
} from '../../shared/domain/decision-contracts.ts';
import { constructAssortmentSuccessfulAttemptEvidence } from '../../shared/domain/decision-evidence.ts';
import type { AssortmentCompleteOrdinaryCandidateSetV1 } from '../../shared/domain/decision-set-query.ts';
import {
  AssortmentOrdinaryResolutionInputSchema,
  resolveAssortmentOrdinary,
} from '../../shared/domain/ordinary-resolution.ts';
import type { AssortmentDecisionEvidenceStore } from '../../shared/domain/ports/decision-evaluation.ts';
import type { AssortmentCategoryClassification } from '../../shared/domain/ports/owner-evidence.ts';
import { assortmentGuestPurchaseEvidenceStoreForScope } from './decision-evidence.repository.ts';
import { issueAssortmentGuestBrowseContext } from './guest-browse-context.repository.ts';
import type { AssortmentGuestBrowseFacts } from './guest-browse-context.repository.ts';
import { readAssortmentGuestPurchaseCandidatesV1 } from './guest-candidates.ts';
import type { AssortmentGuestPurchaseCandidateRequest } from './guest-candidates.ts';
import { guestCategoryClassification, guestProductProofs } from './guest-visibility-proofs.ts';
import {
  anonymousStorefront,
  attemptReferences,
  classificationStillCurrent,
  classify,
  establishOwners,
  ownersStillCurrent,
  publishable,
  sameSets,
} from './storefront-decision-source.ts';
import type { StorefrontVisibilityCalls } from './storefront-decision-source.ts';

/** One attempt, then one bounded retry when a material proof changed (#694). */
const MAXIMUM_ATTEMPTS = 2;

/** Owner services over one scoped transaction. */
export interface StorefrontPurchaseServices {
  readonly issueGuestContext: (
    facts: AssortmentGuestBrowseFacts,
  ) => ReturnType<typeof issueAssortmentGuestBrowseContext>;
  readonly persistEvidence: AssortmentDecisionEvidenceStore['persist'];
  readonly readCandidates: (
    request: AssortmentGuestPurchaseCandidateRequest,
  ) => ReturnType<typeof readAssortmentGuestPurchaseCandidatesV1>;
}

export const storefrontPurchaseServicesForTransaction: ReadServiceFactory<StorefrontPurchaseServices> = (
  transaction,
  scope,
) =>
  Effect.succeed({
    issueGuestContext: (facts) => issueAssortmentGuestBrowseContext(transaction, facts),
    persistEvidence: assortmentGuestPurchaseEvidenceStoreForScope(transaction, scope).persist,
    readCandidates: (request) => readAssortmentGuestPurchaseCandidatesV1(transaction, request),
  });

export type StorefrontPurchaseCalls = StorefrontVisibilityCalls &
  Readonly<{ selectionMeaning: DeclaredCall<typeof selectionStockMeaningOperation, never> }>;

export type StorefrontPurchaseContext = Pick<
  ReadRunContext<StorefrontPurchaseServices, StorefrontPurchaseCalls, NoAccessQuestions>,
  'call' | 'scope' | 'transaction'
>;

const unavailable = (reason: string, cause?: unknown) => {
  const failure = new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};
const unverifiable = (cause?: unknown) => unavailable('Anonymous purchase eligibility cannot be verified', cause);

const decode = <A, I, Input>(schema: Schema.Codec<A, I>, input: Input) =>
  Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError(unverifiable));

/** Nothing is purchasable here and nothing is denied: no owner rule or fact states either for this question. */
const INDETERMINATE: StorefrontPurchaseEligibilityResponse = { outcome: 'INDETERMINATE' };

type Selection = StorefrontPurchaseEligibilityRequest['selection'];

/** Only a plain Variant has a published Catalog meaning, so only a plain Variant is ever decided. */
const isPlainVariant = ({ configuration, packageOption, setComposition }: Selection) =>
  configuration === undefined && packageOption === undefined && setComposition === undefined;

/**
 * Catalog's own statement that exactly this Selection, Unit and Quantity is Current. It refuses a Set without its
 * composition, so a stated plain Variant is an atomic one. Returns the revisions the statement rests on.
 */
const statedRevisions = Effect.fn('StorefrontPurchase.statedRevisions')(function* statedRevisions(
  context: StorefrontPurchaseContext,
  { amount, selection, unitRef }: StorefrontPurchaseEligibilityRequest,
) {
  const request = yield* decode(Schema.toType(selectionStockMeaningOperation.request), { amount, selection, unitRef });
  const answer = callAnswer(yield* context.call('selectionMeaning', request));
  if (Option.isNone(answer)) {
    return yield* unavailable('Catalog did not answer for the Selection');
  }
  return answer.value.outcome === 'STATED'
    ? Option.some(answer.value.sourceRevisionRefs)
    : Option.none<readonly [string, ...string[]]>();
});

interface Attempt {
  readonly operationTime: DateTime.Utc;
  readonly owners: AssortmentGuestBrowseFacts;
  readonly selection: AssortmentCatalogSelection;
  readonly subject: AssortmentGuestPurchaseContext;
  readonly trustedContext: AssortmentTrustedCommerceContext;
}

interface Decided {
  readonly classification: Option.Option<AssortmentCategoryClassification>;
  readonly decision: Extract<AssortmentGovernedDecision, { readonly outcome: 'ELIGIBLE' | 'INELIGIBLE' }>;
  readonly request: AssortmentPurchaseRequest;
}

/** The Catalog classification a CATEGORY rule depends on, held for the final currentness check. */
const classifySelection = Effect.fn('StorefrontPurchase.classifySelection')(function* classifySelection(
  context: StorefrontPurchaseContext,
  operationTime: DateTime.Utc,
  { productRef }: AssortmentCatalogSelection,
) {
  const productId = yield* decode(StorefrontVisibilityProductIdSchema, productRef.resourceId);
  const { observation, products } = yield* classify(context, operationTime, [productId]);
  const product = products.get(productId);
  const { classification: proof } = observation;
  if (proof.state !== 'PROVEN' || product === undefined || product.status !== 'CLASSIFIED') {
    return yield* unavailable('Catalog cannot prove the classification a CATEGORY rule depends on');
  }
  const classification = yield* guestCategoryClassification({
    ancestries: product.ancestries,
    directCategories: product.directCategories,
    ownerRevision: proof.completeness.ownerRevision,
    productRef,
  }).pipe(Effect.mapError(unverifiable));
  return { classification, observation };
});

/**
 * The Selection through the ordinary resolver. `None` when no rule applies to it or the applicable rules conflict:
 * neither makes it purchasable, and neither is an authoritative refusal.
 */
const decide = Effect.fn('StorefrontPurchase.decide')(function* decide(
  attempt: Attempt,
  set: AssortmentCompleteOrdinaryCandidateSetV1,
  classification: Option.Option<AssortmentCategoryClassification>,
) {
  const { operationTime, selection, subject, trustedContext } = attempt;
  const target = { kind: 'CATALOG_SELECTION' as const, selection };
  const resolutionInput = {
    candidates: set.candidates,
    completeness: set.completeness,
    decisionPurpose: 'PURCHASE',
    factCurrentness: set.factCurrentness,
    subject,
    target,
    tenantId: trustedContext.tenantId,
    trustedContext,
  };
  const resolution = resolveAssortmentOrdinary(
    yield* decode(
      Schema.toType(AssortmentOrdinaryResolutionInputSchema),
      Option.match(classification, {
        onNone: () => resolutionInput,
        onSome: (categoryClassification) => ({ ...resolutionInput, categoryClassification }),
      }),
    ),
  );
  if (resolution.kind === 'INDETERMINATE') {
    return yield* unavailable(`The ordinary resolution input is incomplete: ${resolution.reason}`);
  }
  if (resolution.kind !== 'RESOLVED') {
    yield* Effect.logWarning('Anonymous purchase eligibility is undecided', { reason: resolution.kind });
    return Option.none<Decided>();
  }
  const proofs = yield* guestProductProofs({
    candidates: resolution.evidence.candidates,
    classification,
    owners: attempt.owners,
    set,
    trustedContext,
  }).pipe(Effect.mapError(unverifiable));
  const [request, decision] = yield* Effect.all(
    [
      decode(Schema.toType(AssortmentPurchaseRequestSchema), {
        constituent: { catalogSelection: selection, role: 'TOP_LEVEL' },
        decisionPurpose: 'PURCHASE',
        subject,
        trustedContext,
      }),
      decode(Schema.toType(AssortmentGovernedDecisionSchema), {
        evidence: {
          candidates: resolution.evidence.candidates,
          factCurrentness: proofs.factCurrentness,
          operationTime,
          setCompleteness: proofs.setCompleteness,
          subject,
          target,
          trustedContext,
        },
        outcome: resolution.outcome,
      }),
    ],
    { concurrency: 1 },
  );
  if (decision.outcome === 'INDETERMINATE') {
    return yield* unverifiable();
  }
  yield* constructAssortmentSuccessfulAttemptEvidence({ decision, request }).pipe(Effect.mapError(unverifiable));
  return Option.some<Decided>({ classification, decision, request });
});

/** What the decision rests on: Catalog's revisions, the participating rules and the proof of the complete set. */
const revisionRefs = (
  [first, ...catalog]: readonly [string, ...string[]],
  { decision }: Decided,
  set: AssortmentCompleteOrdinaryCandidateSetV1,
): readonly [string, ...string[]] => [
  first,
  ...new Set([
    ...catalog,
    ...(decision.evidence.candidates ?? []).flatMap(({ bindingRef, ruleRevision }) =>
      [bindingRef, ruleRevision.sourceRef].map((ref) => `${ref.resourceType}:${ref.resourceId}`),
    ),
    `commerce.assortment.decision-set:${set.completeness.evidence.proof.evidenceRef.resourceId}`,
  ]),
];

/** `None` when a material owner fact or set changed under the attempt, which then states nothing. */
const evaluateOnce = Effect.fn('StorefrontPurchase.evaluateOnce')(function* evaluateOnce(
  context: StorefrontPurchaseContext,
  question: StorefrontPurchaseEligibilityRequest,
) {
  const storefront = yield* anonymousStorefront(context.scope);
  const { marketId } = question;
  const operationTime = yield* DateTime.now;
  const established = yield* establishOwners(context, storefront, operationTime, marketId);
  if (Result.isFailure(established) || !isPlainVariant(question.selection)) {
    return Option.some(INDETERMINATE);
  }
  const owners = established.success;
  const stated = yield* statedRevisions(context, question);
  if (Option.isNone(stated)) {
    return Option.some(INDETERMINATE);
  }
  const { productRef, variantRef } = question.selection;
  const [selection, { trustedContext }] = yield* Effect.all(
    [
      decode(AssortmentCatalogSelectionSchema, {
        configuration: { kind: 'NONE' },
        productRef,
        variantKind: 'ATOMIC',
        variantRef,
      }),
      attemptReferences(storefront, operationTime, owners, []),
    ],
    { concurrency: 1 },
  );

  const observed = yield* context.transaction(
    Effect.fn('StorefrontPurchase.observeCandidates')(function* observe(services) {
      const issued = yield* services.issueGuestContext(owners);
      const subject = yield* decode(AssortmentGuestPurchaseContextSchema, {
        guestEvidence: { evidenceRef: issued, ownerModuleId: 'commerce.assortment' },
        kind: 'GUEST_PURCHASE_CONTEXT',
      });
      const candidateRequest = { selections: [selection], subject, trustedContext };
      return { candidateRequest, sets: yield* services.readCandidates(candidateRequest), subject };
    }),
  );
  const [set] = observed.sets;
  // No applicable rule at all is Assortment Missing Configuration: nothing is purchasable until an owner says so.
  if (set === undefined || set.candidates.length === 0) {
    return Option.some(INDETERMINATE);
  }
  const classified = set.candidates.some(({ selector }) => selector.kind === 'CATEGORY')
    ? Option.some(yield* classifySelection(context, operationTime, selection))
    : Option.none<Effect.Success<ReturnType<typeof classifySelection>>>();
  const attempt: Attempt = { operationTime, owners, selection, subject: observed.subject, trustedContext };
  const decision = yield* decide(attempt, set, classified.pipe(Option.map(({ classification }) => classification)));
  if (Option.isNone(decision)) {
    return Option.some(INDETERMINATE);
  }
  const decided = decision.value;

  // Independent re-reads after the decision was made; all of them still precede the publishing transaction.
  const [ownersCurrent, classificationCurrent, statedAfter] = yield* Effect.all(
    [
      ownersStillCurrent(context, storefront, operationTime, marketId, owners),
      Option.match(classified, {
        onNone: () => Effect.succeed(true),
        onSome: ({ observation }) => classificationStillCurrent(context, observation),
      }),
      statedRevisions(context, question),
    ],
    { concurrency: 3 },
  );
  if (!ownersCurrent || !classificationCurrent || Option.isNone(statedAfter)) {
    return Option.none<StorefrontPurchaseEligibilityResponse>();
  }
  if (statedAfter.value.join('\n') !== stated.value.join('\n')) {
    return Option.none<StorefrontPurchaseEligibilityResponse>();
  }

  // The set is read again and the outcome is published with its evidence in this one transaction.
  const published = yield* context.transaction(
    Effect.fn('StorefrontPurchase.publish')(function* publishOutcome(services) {
      const sets = yield* services.readCandidates(observed.candidateRequest);
      const [fresh] = sets;
      if (
        fresh === undefined ||
        !sameSets(observed.sets, sets) ||
        !(yield* publishable(attempt, { ...decided, productRef: selection.productRef }, fresh))
      ) {
        return Option.none<Effect.Success<ReturnType<typeof services.persistEvidence>>>();
      }
      return Option.some(
        yield* services.persistEvidence({
          constituent: decided.request.constituent,
          decision: decided.decision,
          request: decided.request,
        }),
      );
    }),
  );
  if (Option.isNone(published)) {
    return Option.none<StorefrontPurchaseEligibilityResponse>();
  }
  return Option.some<StorefrontPurchaseEligibilityResponse>({
    decidedAt: operationTime,
    decisionEvidenceId: published.value.evidenceRef.resourceId,
    outcome: decided.decision.outcome,
    sourceRevisionRefs: revisionRefs(stated.value, decided, set),
  });
});

/**
 * Current anonymous PURCHASE eligibility of one exact Selection for the verified storefront. ELIGIBLE and INELIGIBLE
 * rest only on an owner's own rule over complete, Current and finally revalidated facts; they are recorded. Without
 * such a rule the answer is INDETERMINATE, and a fact that cannot be established fails the request.
 */
export const evaluateStorefrontPurchaseEligibility = Effect.fn('StorefrontPurchase.evaluate')(function* evaluate(
  context: StorefrontPurchaseContext,
  question: StorefrontPurchaseEligibilityRequest,
) {
  const attempt = evaluateOnce(context, question).pipe(
    Effect.catchTags({
      AssortmentDependencyFailureError: (cause) => Effect.fail(unverifiable(cause)),
      AssortmentPolicyPersistenceUnavailable: (cause) => Effect.fail(unavailable(cause.reason, cause)),
      SchemaError: (cause) => Effect.fail(unverifiable(cause)),
    }),
  );
  const answer = yield* attempt.pipe(Effect.repeat({ times: MAXIMUM_ATTEMPTS - 1, until: Option.isSome }));
  return yield* Effect.fromOption(answer).pipe(
    Effect.mapError((cause) => unavailable('Anonymous purchase facts did not stabilise', cause)),
  );
});
