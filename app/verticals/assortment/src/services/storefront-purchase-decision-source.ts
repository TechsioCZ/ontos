import { StorefrontVisibilityProductIdSchema } from '@app/assortment-storefront-contracts/storefront-visibility';
import type {
  StorefrontPurchaseEligibilityRequest,
  StorefrontPurchaseEligibilityResponse,
} from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import { selectionStockMeaningOperation } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { SelectionStockMeaningResponse } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { ReadServiceFactory } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { DateTime, Effect, Option, Result, Schema } from 'effect';

import {
  AssortmentCatalogSelectionSchema,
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
import type { AssortmentCompleteOrdinaryCandidateSetV1 } from '../../shared/domain/decision-set-query.ts';
import type { AssortmentDecisionEvidenceStore } from '../../shared/domain/ports/decision-evaluation.ts';
import type { AssortmentCategoryClassification } from '../../shared/domain/ports/owner-evidence.ts';
import { assortmentGuestPurchaseEvidenceStoreForScope } from './decision-evidence.repository.ts';
import { issueAssortmentGuestBrowseContext } from './guest-browse-context.repository.ts';
import type { AssortmentGuestBrowseFacts } from './guest-browse-context.repository.ts';
import { readAssortmentGuestPurchaseCandidatesV1 } from './guest-candidates.ts';
import type { AssortmentGuestPurchaseCandidateRequest } from './guest-candidates.ts';
import { guestCategoryClassification } from './guest-visibility-proofs.ts';
import {
  anonymousStorefront,
  attemptReferences,
  classificationStillCurrent,
  classify,
  establishOwners,
  MAXIMUM_ATTEMPTS,
  ownersStillCurrent,
  publishable,
  resolveGuestDecision,
  sameSets,
  unavailable,
} from './storefront-decision-source.ts';
import type { StorefrontVisibilityCalls } from './storefront-decision-source.ts';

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

const unverifiable = (cause?: unknown) => unavailable('Anonymous purchase eligibility cannot be verified', cause);

const decode = <A, I, Input>(schema: Schema.Codec<A, I>, input: Input) =>
  Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError(unverifiable));

/** Nothing is purchasable here and nothing is denied: no owner rule or fact states either for this question. */
const INDETERMINATE: StorefrontPurchaseEligibilityResponse = { outcome: 'INDETERMINATE' };

type Selection = StorefrontPurchaseEligibilityRequest['selection'];

/** Only a plain Variant has a published Catalog meaning, so only a plain Variant is ever decided. */
const isPlainVariant = ({ configuration, packageOption, setComposition }: Selection) =>
  configuration === undefined && packageOption === undefined && setComposition === undefined;

type Stated = Extract<SelectionStockMeaningResponse, { readonly outcome: 'STATED' }>;

const liveAt = ({ assessedAt, validUntil }: Stated, now: DateTime.Utc) =>
  DateTime.isLessThanOrEqualTo(DateTime.makeUnsafe(assessedAt), now) &&
  (validUntil === undefined || DateTime.isLessThan(now, DateTime.makeUnsafe(validUntil)));

/** Catalog owns the opaque meaning identity for the exact Selection, Unit and Quantity requested. */
const statedMeaning = Effect.fn('StorefrontPurchase.statedMeaning')(function* statedMeaning(
  context: StorefrontPurchaseContext,
  { amount, selection, unitRef }: StorefrontPurchaseEligibilityRequest,
) {
  const request = yield* decode(Schema.toType(selectionStockMeaningOperation.request), { amount, selection, unitRef });
  const answer = callAnswer(yield* context.call('selectionMeaning', request));
  if (Option.isNone(answer)) {
    return yield* unavailable('Catalog did not answer for the Selection');
  }
  const statement = yield* decode(selectionStockMeaningOperation.response, answer.value);
  if (statement.outcome !== 'STATED') {
    return Option.none<Stated>();
  }
  if (!liveAt(statement, yield* DateTime.now)) {
    return yield* unavailable('Catalog did not provide a current Selection meaning');
  }
  return Option.some(statement);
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
  const { selection, subject, trustedContext } = attempt;
  return yield* resolveGuestDecision({
    attempt,
    classification,
    decisionPurpose: 'PURCHASE',
    request: decode(Schema.toType(AssortmentPurchaseRequestSchema), {
      constituent: { catalogSelection: selection, role: 'TOP_LEVEL' },
      decisionPurpose: 'PURCHASE',
      subject,
      trustedContext,
    }),
    set,
    target: { kind: 'CATALOG_SELECTION', selection },
    undecided: 'Anonymous purchase eligibility is undecided',
    unverifiable,
  });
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
  const plainVariant = isPlainVariant(question.selection);
  // Registry, Market and Catalog are asked at once: no question needs another owner's answer. Their answers are judged
  // in one fixed order, and each is asked again after the decision.
  const [ownersAnswer, meaningAnswer] = yield* Effect.all(
    [
      Effect.exit(establishOwners(context, storefront, operationTime, marketId)),
      Effect.exit(plainVariant ? statedMeaning(context, question) : Effect.succeed(Option.none<Stated>())),
    ],
    { concurrency: 2 },
  );
  const established = yield* ownersAnswer;
  if (Result.isFailure(established) || !plainVariant) {
    return Option.some(INDETERMINATE);
  }
  const owners = established.success;
  const stated = yield* meaningAnswer;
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
      statedMeaning(context, question),
    ],
    { concurrency: 3 },
  );
  if (!ownersCurrent || !classificationCurrent || Option.isNone(statedAfter)) {
    return Option.none<StorefrontPurchaseEligibilityResponse>();
  }
  const initial = stated.value;
  const final = statedAfter.value;
  if (
    initial.exactSelectionMeaning.id !== final.exactSelectionMeaning.id ||
    initial.sourceRevisionRefs.length !== final.sourceRevisionRefs.length ||
    initial.sourceRevisionRefs.some((ref, index) => ref !== final.sourceRevisionRefs[index])
  ) {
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
      const now = yield* DateTime.now;
      if (!liveAt(initial, now) || !liveAt(final, now)) {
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
    sourceRevisionRefs: revisionRefs(initial.sourceRevisionRefs, decided, set),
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
      SchemaError: (cause) => cause.pipe(unverifiable, Effect.fail),
    }),
  );
  const answer = yield* attempt.pipe(Effect.repeat({ times: MAXIMUM_ATTEMPTS - 1, until: Option.isSome }));
  return yield* Effect.fromOption(answer).pipe(
    Effect.mapError((cause) => unavailable('Anonymous purchase facts did not stabilise', cause)),
  );
});
