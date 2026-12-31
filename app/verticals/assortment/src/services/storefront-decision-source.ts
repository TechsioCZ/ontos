import { StorefrontVisibilityProductIdSchema } from '@app/assortment-storefront-contracts/storefront-visibility';
import type { StorefrontVisibilityProductId } from '@app/assortment-storefront-contracts/storefront-visibility';
import type { StorefrontProductVisibilityRequest } from '@app/assortment-storefront-contracts/storefront-product-visibility';
import { PublicationDisclosureRequestSchema } from '@app/assortment-contracts/publication-disclosure';
import type {
  PublicationDisclosureRequest,
  PublicationDisclosureResponse,
} from '@app/assortment-contracts/publication-disclosure';
import { assortmentProductClassificationBatchV1Operation } from '@app/catalog/api/assortment-product-classification-batch-v1';
import type { AssortmentClassificationBatchObservationV1 } from '@app/catalog/api/assortment-product-classification-batch-v1';
import { resolveCommerceMarketOperation } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { ReadHandlerUnavailable, ReadPermissionDenied, trustedNow } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { currentStorefrontApplicationOperation } from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Option, Result, Schema } from 'effect';

import {
  AssortmentGovernedDecisionSchema,
  AssortmentGuestPurchaseContextSchema,
  AssortmentTrustedCommerceContextSchema,
  AssortmentVisibilityRequestSchema,
  CatalogProductRefSchema,
} from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentGovernedDecision,
  AssortmentGuestPurchaseContext,
  AssortmentTrustedCommerceContext,
  AssortmentCatalogSelection,
  AssortmentPurchaseRequest,
  AssortmentVisibilityRequest,
  CatalogProductRef,
} from '../../shared/domain/decision-contracts.ts';
import { constructAssortmentSuccessfulAttemptEvidence } from '../../shared/domain/decision-evidence.ts';
import type { AssortmentCompleteOrdinaryCandidateSetV1 } from '../../shared/domain/decision-set-query.ts';
import { AssortmentDiscoveryInclusionDecisionSchema } from '../../shared/domain/disclosure-contracts.ts';
import { revalidateAssortmentAttempt } from '../../shared/domain/final-revalidation.ts';
import {
  AssortmentOrdinaryResolutionInputSchema,
  resolveAssortmentOrdinary,
} from '../../shared/domain/ordinary-resolution.ts';
import type { AssortmentDecisionEvidenceStore } from '../../shared/domain/ports/decision-evaluation.ts';
import type { AssortmentCategoryClassification } from '../../shared/domain/ports/owner-evidence.ts';
import { assortmentGuestVisibilityEvidenceStoreForScope } from './decision-evidence.repository.ts';
import {
  AssortmentGuestBrowseFactsSchema,
  issueAssortmentGuestBrowseContext,
} from './guest-browse-context.repository.ts';
import type { AssortmentGuestBrowseFacts } from './guest-browse-context.repository.ts';
import { readAssortmentGuestVisibilityCandidatesV1 } from './guest-candidates.ts';
import type { AssortmentGuestVisibilityCandidateRequest } from './guest-candidates.ts';
import {
  guestCategoryClassification,
  guestProductProofs,
  guestVisibilityOwnerEvidence,
} from './guest-visibility-proofs.ts';
import {
  publicationDisclosureAnswer,
  publicationProductsToClassify,
  publicationRulePurpose,
  publicationRulesOver,
} from './publication-disclosure.service.ts';

/** One attempt, then one bounded retry when a material proof changed (#694). */
export const MAXIMUM_ATTEMPTS = 2;

/** A target that names no Product, for observing the applicable rules of a request that asks about none. */
const NO_PRODUCT_ID = StorefrontVisibilityProductIdSchema.make('00000000-0000-0000-0000-000000000000');

/** Owner services over one scoped transaction. */
export interface StorefrontVisibilityServices {
  readonly issueGuestContext: (
    facts: AssortmentGuestBrowseFacts,
  ) => ReturnType<typeof issueAssortmentGuestBrowseContext>;
  readonly persistEvidence: AssortmentDecisionEvidenceStore['persist'];
  readonly readCandidates: (
    request: AssortmentGuestVisibilityCandidateRequest,
  ) => ReturnType<typeof readAssortmentGuestVisibilityCandidatesV1>;
  /** The rules bound SHARED for the named companies: what anyone may see, whoever they are. */
  readonly readPublicRules: ReturnType<typeof publicationRulesOver>['readRules'];
}

export const storefrontVisibilityServicesForTransaction: ReadServiceFactory<StorefrontVisibilityServices> = (
  transaction,
  scope,
) =>
  Effect.succeed({
    issueGuestContext: (facts) => issueAssortmentGuestBrowseContext(transaction, facts),
    persistEvidence: assortmentGuestVisibilityEvidenceStoreForScope(transaction, scope).persist,
    readCandidates: (request) => readAssortmentGuestVisibilityCandidatesV1(transaction, request),
    readPublicRules: publicationRulesOver(transaction).readRules,
  });

/** The owner reads every storefront visibility read declares under these names. */
export type StorefrontVisibilityCalls = Readonly<{
  application: DeclaredCall<typeof currentStorefrontApplicationOperation, never>;
  classification: DeclaredCall<typeof assortmentProductClassificationBatchV1Operation, never>;
  market: DeclaredCall<typeof resolveCommerceMarketOperation, never>;
}>;

export type StorefrontVisibilityContext = Pick<
  ReadRunContext<StorefrontVisibilityServices, StorefrontVisibilityCalls, NoAccessQuestions>,
  'call' | 'scope' | 'transaction'
>;

/** What asking the owner facts of an anonymous storefront request needs, whatever is decided from them. */
export type StorefrontOwnerContext = Pick<StorefrontVisibilityContext, 'call' | 'scope'>;

export interface StorefrontVisibilityQuestion {
  readonly marketId?: string | undefined;
  readonly productIds: readonly StorefrontVisibilityProductId[];
  /** Detail access records Decision Evidence; a discovery inclusion is not a decision (#701). */
  readonly purpose: 'DETAIL' | 'DISCOVERY';
}

export type StorefrontVisibilityAnswer =
  | Readonly<{ kind: 'MARKET_SELECTION_REQUIRED' | 'MARKET_UNAVAILABLE' }>
  | Readonly<{
      disclosableProductIds: readonly StorefrontVisibilityProductId[];
      kind: 'EVALUATED';
      marketId: string;
    }>;

export const unavailable = (reason: string, cause?: unknown) => {
  const failure = new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};
const unverifiable = (cause?: unknown) => unavailable('Anonymous Product visibility cannot be verified', cause);
const refused = (reason: string) => new ReadPermissionDenied({ code: 'read_permission_denied', reason });

const decode = <A, I, Input>(schema: Schema.Codec<A, I>, input: Input) =>
  Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError(unverifiable));

/** The verified requester: the storefront's own credential, never a relayed person or customer. */
interface Storefront {
  readonly appId: string;
  readonly legalEntityId: string;
  readonly tenantId: string;
}

export const anonymousStorefront = (scope: OperationalScope) => {
  const { authMethod, legalEntityId, tenantId, trustedStorefrontId } = scope;
  return authMethod === 'api_key' && legalEntityId !== undefined && trustedStorefrontId !== undefined
    ? Effect.succeed<Storefront>({ appId: trustedStorefrontId, legalEntityId, tenantId })
    : Effect.fail(refused('Anonymous Product visibility requires a verified storefront'));
};

const VisibilityChannelSchema = Schema.Literals(['B2B', 'B2C']);
type VisibilityChannel = typeof VisibilityChannelSchema.Type;

const sellerRef = ({ legalEntityId, tenantId }: Storefront) => ({
  moduleId: 'core.identity',
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
});

const marketCatalogRef = (resourceId: string, tenantId: string) => ({
  moduleId: 'commerce.market-catalog',
  resourceId,
  resourceType: 'commerce.market-catalog.market',
  tenantId,
});

const currentApplication = Effect.fn('StorefrontVisibility.currentApplication')(function* currentApplication(
  context: StorefrontOwnerContext,
  storefront: Storefront,
  operationTime: DateTime.Utc,
  channel: VisibilityChannel = 'B2C',
) {
  const request = yield* decode(currentStorefrontApplicationOperation.request, {
    effectiveAt: DateTime.formatIso(operationTime),
    requestedChannel: channel,
    storefrontAppId: storefront.appId,
    tenantId: storefront.tenantId,
  });
  const answer = callAnswer(yield* context.call('application', request));
  if (Option.isNone(answer)) {
    return yield* unavailable('The Storefront Registry did not answer');
  }
  const current = answer.value;
  if (
    current.tenantId !== request.tenantId ||
    current.storefrontAppId !== request.storefrontAppId ||
    current.requestedChannel !== request.requestedChannel ||
    current.effectiveAt !== request.effectiveAt
  ) {
    return yield* unavailable('The Storefront Registry answered another question');
  }
  return current;
});

/** The Registry facts of a Current B2C application; any other answer proves nothing about one. */
const applicationFacts = (current: Effect.Success<ReturnType<typeof currentApplication>>) =>
  current.outcome === 'CURRENT' && current.storefrontApplicationId !== undefined
    ? Option.some({
        storefrontOwnerRevision: current.ownerRevision,
        storefrontResourceId: current.storefrontApplicationId,
      })
    : Option.none();

const resolveMarket = Effect.fn('StorefrontVisibility.resolveMarket')(function* resolveMarket(
  context: StorefrontOwnerContext,
  storefront: Storefront,
  operationTime: DateTime.Utc,
  marketId: string | undefined,
  channel: VisibilityChannel = 'B2C',
) {
  const base = {
    channel,
    effectiveAt: DateTime.formatIso(operationTime),
    sellingLegalEntityRestriction: sellerRef(storefront),
    storefrontRef: { appId: storefront.appId, tenantId: storefront.tenantId },
  };
  const request = yield* decode(
    resolveCommerceMarketOperation.request,
    marketId === undefined
      ? base
      : {
          ...base,
          explicitSelection: {
            marketRef: marketCatalogRef(marketId, storefront.tenantId),
            sellingLegalEntityRef: sellerRef(storefront),
          },
        },
  );
  const answer = callAnswer(yield* context.call('market', request));
  return Option.isNone(answer) ? yield* unavailable('The Commerce Market owner did not answer') : answer.value;
});

type MarketAnswer = Effect.Success<ReturnType<typeof resolveMarket>>;

/** The facts of the one Market resolved for exactly this Seller, Channel and selector. */
const marketFacts = (
  answer: MarketAnswer,
  storefront: Storefront,
  marketId: string | undefined,
  requested: VisibilityChannel = 'B2C',
) => {
  if (answer.outcome !== 'MARKET_RESOLVED') {
    return Option.none();
  }
  const { channel, marketDefinitionRevisionRef, marketRef, sellingLegalEntityRef } = answer.selectedTuple;
  return channel === requested &&
    sellingLegalEntityRef.resourceId === storefront.legalEntityId &&
    marketRef.tenantId === storefront.tenantId &&
    (marketId === undefined || marketRef.resourceId === marketId)
    ? Option.some({
        marketAssociationRevision: answer.associationRevision,
        marketDefinitionRevisionResourceId: marketDefinitionRevisionRef.resourceId,
        marketOwnerRevision: answer.completenessEvidence.ownerRevision,
        marketResourceId: marketRef.resourceId,
      })
    : Option.none();
};

export const classify = Effect.fn('StorefrontVisibility.classify')(function* classify(
  context: StorefrontOwnerContext,
  operationTime: DateTime.Utc,
  productIds: readonly StorefrontVisibilityProductId[],
) {
  const request = yield* decode(assortmentProductClassificationBatchV1Operation.request, {
    request: { effectiveAt: DateTime.formatIso(operationTime), operation: 'OBSERVE', productIds },
  });
  const answer = callAnswer(yield* context.call('classification', request));
  if (Option.isNone(answer) || answer.value.operation !== 'OBSERVE') {
    return yield* unavailable('Catalog did not classify the Products');
  }
  const { observation } = answer.value;
  const products = new Map<string, (typeof observation.products)[number]>(
    observation.products.map((product) => [product.productRef.resourceId, product]),
  );
  if (
    DateTime.toEpochMillis(observation.effectiveAt) !== DateTime.toEpochMillis(operationTime) ||
    products.size !== productIds.length ||
    !productIds.every((productId) => products.get(productId)?.productRef.tenantId === context.scope.tenantId)
  ) {
    return yield* unavailable('Catalog classified other Products');
  }
  return { observation, products };
});

export const classificationStillCurrent = Effect.fn('StorefrontVisibility.classificationStillCurrent')(
  function* classificationStillCurrent(
    context: StorefrontOwnerContext,
    observation: AssortmentClassificationBatchObservationV1,
  ) {
    const answer = callAnswer(
      yield* context.call('classification', { request: { observation, operation: 'VERIFY_CURRENT' } }),
    );
    if (Option.isNone(answer) || answer.value.operation !== 'VERIFY_CURRENT' || answer.value.status === 'UNAVAILABLE') {
      return yield* unavailable('Catalog could not verify the classification');
    }
    return answer.value.status === 'CURRENT';
  },
);

/** One Product's outcome, held until its proofs are finally revalidated. */
interface DecidedProduct {
  readonly classification: Option.Option<AssortmentCategoryClassification>;
  readonly decision: Extract<AssortmentGovernedDecision, { readonly outcome: 'ELIGIBLE' | 'INELIGIBLE' }>;
  readonly index: number;
  readonly productId: StorefrontVisibilityProductId;
  readonly request: AssortmentVisibilityRequest;
}

interface AttemptContext {
  readonly operationTime: DateTime.Utc;
  readonly owners: AssortmentGuestBrowseFacts;
  readonly subject: AssortmentGuestPurchaseContext;
  readonly trustedContext: AssortmentTrustedCommerceContext;
}

interface ProductInput {
  readonly categoryMaterial: boolean;
  readonly classified: Effect.Success<ReturnType<typeof classify>>;
  readonly index: number;
  readonly productId: StorefrontVisibilityProductId;
  readonly productRef: CatalogProductRef;
  readonly set: AssortmentCompleteOrdinaryCandidateSetV1;
}

interface GuestDecisionQuestion<Request extends AssortmentVisibilityRequest | AssortmentPurchaseRequest> {
  readonly attempt: Pick<AttemptContext, 'operationTime' | 'owners' | 'subject' | 'trustedContext'>;
  readonly classification: Option.Option<AssortmentCategoryClassification>;
  readonly decisionPurpose: Request['decisionPurpose'];
  readonly request: Effect.Effect<Request, ReadHandlerUnavailable>;
  readonly set: AssortmentCompleteOrdinaryCandidateSetV1;
  readonly target:
    | { readonly kind: 'CATALOG_SELECTION'; readonly selection: AssortmentCatalogSelection }
    | { readonly kind: 'PRODUCT'; readonly productRef: CatalogProductRef };
  /** What is logged when no rule applies or the applicable rules conflict. */
  readonly undecided: string;
  readonly unverifiable: (cause?: unknown) => ReadHandlerUnavailable;
}

/**
 * One target through the ordinary resolver, with its proofs and its decision. `None` when no rule applies to it or the
 * applicable rules conflict.
 */
export const resolveGuestDecision = Effect.fnUntraced(function* resolveGuestDecision<
  Request extends AssortmentVisibilityRequest | AssortmentPurchaseRequest,
>({
  attempt,
  classification,
  decisionPurpose,
  request: decodeRequest,
  set,
  target,
  undecided,
  unverifiable: failed,
}: GuestDecisionQuestion<Request>) {
  const decodeAs = <A, I, Input>(schema: Schema.Codec<A, I>, input: Input) =>
    Schema.decodeUnknownEffect(schema)(input).pipe(Effect.mapError(failed));
  const { operationTime, subject, trustedContext } = attempt;
  const resolutionInput = {
    candidates: set.candidates,
    completeness: set.completeness,
    decisionPurpose,
    factCurrentness: set.factCurrentness,
    subject,
    target,
    tenantId: trustedContext.tenantId,
    trustedContext,
  };
  const resolution = resolveAssortmentOrdinary(
    yield* decodeAs(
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
    yield* Effect.logWarning(undecided, { reason: resolution.kind });
    return Option.none();
  }
  const proofs = yield* guestProductProofs({
    candidates: resolution.evidence.candidates,
    classification,
    owners: attempt.owners,
    set,
    trustedContext,
  }).pipe(Effect.mapError(failed));
  const [request, decision] = yield* Effect.all(
    [
      decodeRequest,
      decodeAs(Schema.toType(AssortmentGovernedDecisionSchema), {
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
    return yield* failed();
  }
  yield* constructAssortmentSuccessfulAttemptEvidence({ decision, request }).pipe(Effect.mapError(failed));
  return Option.some({ classification, decision, request });
});

/**
 * One Product through the ordinary resolver. `None` means this Product cannot be disclosed for a reason of its own
 * (absent, unclassifiable, no applicable rule or conflicting rules); it is no authoritative outcome.
 */
const decideProduct = Effect.fn('StorefrontVisibility.decideProduct')(function* decideProduct(
  attempt: AttemptContext,
  { categoryMaterial, classified, index, productId, productRef, set }: ProductInput,
) {
  const product = classified.products.get(productId);
  const { classification: proof } = classified.observation;
  if (
    product === undefined ||
    product.status === 'NOT_FOUND' ||
    (categoryMaterial && product.status !== 'CLASSIFIED')
  ) {
    return Option.none<DecidedProduct>();
  }
  const classification =
    categoryMaterial && product.status === 'CLASSIFIED' && proof.state === 'PROVEN'
      ? Option.some(
          yield* guestCategoryClassification({
            ancestries: product.ancestries,
            directCategories: product.directCategories,
            ownerRevision: proof.completeness.ownerRevision,
            productRef,
          }).pipe(Effect.mapError(unverifiable)),
        )
      : Option.none<AssortmentCategoryClassification>();
  const { subject, trustedContext } = attempt;
  const resolved = yield* resolveGuestDecision({
    attempt,
    classification,
    decisionPurpose: 'VISIBILITY',
    request: decode(Schema.toType(AssortmentVisibilityRequestSchema), {
      decisionPurpose: 'VISIBILITY',
      productRef,
      subject,
      trustedContext,
    }),
    set,
    target: { kind: 'PRODUCT', productRef },
    undecided: 'Anonymous visibility left a Product undecided',
    unverifiable,
  });
  return resolved.pipe(Option.map((decided): DecidedProduct => ({ ...decided, index, productId })));
});

/** The final publication gate for one outcome of either purpose, over proofs re-established in this transaction. */
export const publishable = Effect.fn('StorefrontDecision.publishable')(function* publishable(
  attempt: Pick<AttemptContext, 'operationTime' | 'owners' | 'trustedContext'>,
  item: Pick<DecidedProduct, 'classification' | 'decision'> & { readonly productRef: CatalogProductRef },
  fresh: AssortmentCompleteOrdinaryCandidateSetV1,
) {
  const { operationTime, owners, trustedContext } = attempt;
  const { evidence } = item.decision;
  const current = yield* guestProductProofs({
    candidates: evidence.candidates ?? [],
    classification: item.classification,
    owners,
    set: fresh,
    trustedContext,
  });
  const { tenantId } = trustedContext;
  const result = yield* revalidateAssortmentAttempt({
    buildAttempt: () =>
      Effect.succeed({
        decision: item.decision,
        factRequests: evidence.factCurrentness.map(({ factRef }) => ({ factRef, observedAt: operationTime, tenantId })),
        setRequests: evidence.setCompleteness.map(({ predicate, scope }) => ({
          asOf: operationTime,
          predicate,
          scope,
          scopeRef: item.productRef,
          tenantId,
        })),
      }),
    maxAttempts: 1,
    ownerEvidence: guestVisibilityOwnerEvidence(current),
  });
  return result.kind === 'PUBLISHED';
});

/** Assortment Discovery Disclosure Contract v1: inclusion rests on this request's own ELIGIBLE proof. */
const discoveryInclusion = (attempt: AttemptContext, item: DecidedProduct) => {
  const context = { decisionPurpose: 'VISIBILITY', subject: attempt.subject, trustedContext: attempt.trustedContext };
  const { productRef } = item.request;
  const [candidateSetProof] = item.decision.evidence.setCompleteness;
  return decode(Schema.toType(AssortmentDiscoveryInclusionDecisionSchema), {
    context,
    coverage: { context, productRef, proof: candidateSetProof?.proof, state: 'ESTABLISHED' },
    decision: 'INCLUDE',
    productRef,
  });
};

const sameOwnerFacts = Schema.toEquivalence(AssortmentGuestBrowseFactsSchema);

/**
 * Registry and Market facts of this request, or the Market answer that ends it before any Product is read. Neither
 * question needs the other's answer, so both are asked at once; the Registry's is judged first, whichever came first.
 */
export const establishOwners = Effect.fn('StorefrontVisibility.establishOwners')(function* establishOwners(
  context: StorefrontOwnerContext,
  storefront: Storefront,
  operationTime: DateTime.Utc,
  marketId: string | undefined,
) {
  const [applicationAnswer, marketAnswer] = yield* Effect.all(
    [
      Effect.exit(currentApplication(context, storefront, operationTime)),
      Effect.exit(resolveMarket(context, storefront, operationTime, marketId)),
    ],
    { concurrency: 2 },
  );
  const application = yield* applicationAnswer;
  if (
    application.outcome === 'NOT_FOUND' ||
    application.outcome === 'NOT_CURRENT' ||
    application.outcome === 'CHANNEL_NOT_ALLOWED'
  ) {
    return yield* refused('The storefront application is not Current for anonymous B2C browsing');
  }
  const registry = applicationFacts(application);
  if (Option.isNone(registry)) {
    return yield* unavailable('The Storefront Registry could not establish the application');
  }
  const market = yield* marketAnswer;
  if (market.outcome === 'MARKET_SELECTION_REQUIRED') {
    return Result.fail<StorefrontVisibilityAnswer>({ kind: 'MARKET_SELECTION_REQUIRED' });
  }
  if (
    market.outcome === 'MARKET_NOT_ACTIVE' ||
    market.outcome === 'MARKET_NOT_ALLOWED_FOR_STOREFRONT' ||
    market.outcome === 'MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL'
  ) {
    return Result.fail<StorefrontVisibilityAnswer>({ kind: 'MARKET_UNAVAILABLE' });
  }
  const resolved = marketFacts(market, storefront, marketId);
  if (Option.isNone(resolved)) {
    return yield* unavailable('The Commerce Market could not be established');
  }
  return Result.succeed(
    yield* decode(AssortmentGuestBrowseFactsSchema, {
      ...registry.value,
      ...resolved.value,
      channelResourceId: 'B2C',
      storefrontAppId: storefront.appId,
    }),
  );
});

/** Whether Registry and Market still answer exactly the facts the attempt used. */
export const ownersStillCurrent = Effect.fn('StorefrontVisibility.ownersStillCurrent')(function* ownersStillCurrent(
  context: StorefrontOwnerContext,
  storefront: Storefront,
  operationTime: DateTime.Utc,
  marketId: string | undefined,
  owners: AssortmentGuestBrowseFacts,
) {
  // Both facts were established before, so neither answer now decides whether the other is asked.
  const [application, resolved] = yield* Effect.all(
    [
      currentApplication(context, storefront, operationTime),
      resolveMarket(context, storefront, operationTime, marketId),
    ],
    { concurrency: 2 },
  );
  const answered = Option.all([applicationFacts(application), marketFacts(resolved, storefront, marketId)]);
  if (Option.isNone(answered)) {
    return false;
  }
  const [registryAfter, marketAfter] = answered.value;
  const after = yield* decode(AssortmentGuestBrowseFactsSchema, { ...owners, ...registryAfter, ...marketAfter });
  return sameOwnerFacts(owners, after);
});

/** The attempt's own trusted context: every reference is owner-verified or comes from the verified scope. */
export const attemptReferences = Effect.fn('StorefrontVisibility.attemptReferences')(function* attemptReferences(
  storefront: Storefront,
  operationTime: DateTime.Utc,
  owners: AssortmentGuestBrowseFacts,
  productIds: readonly StorefrontVisibilityProductId[],
) {
  const { tenantId } = storefront;
  const productRefs = yield* Effect.forEach(
    productIds,
    (resourceId) =>
      decode(CatalogProductRefSchema, {
        moduleId: 'commerce.catalog',
        resourceId,
        resourceType: 'commerce.catalog.product',
        tenantId,
      }),
    { concurrency: 1 },
  );
  const trustedContext = yield* decode(AssortmentTrustedCommerceContextSchema, {
    channelRef: { moduleId: 'commerce.channel', resourceId: 'B2C', resourceType: 'commerce.channel.channel', tenantId },
    commerceMarketRef: marketCatalogRef(owners.marketResourceId, tenantId),
    operationTime: DateTime.formatIso(operationTime),
    sellingLegalEntityRef: sellerRef(storefront),
    storefrontRef: {
      moduleId: 'commerce.storefront-registry',
      resourceId: owners.storefrontResourceId,
      resourceType: 'commerce.storefront-registry.storefront-application',
      tenantId,
    },
    tenantId,
  });
  return { productRefs, trustedContext };
});

/** Issues the browse context and reads the complete candidate sets in one transaction. */
const observeCandidates = (
  context: StorefrontVisibilityContext,
  owners: AssortmentGuestBrowseFacts,
  references: Effect.Success<ReturnType<typeof attemptReferences>>,
) =>
  context.transaction(
    Effect.fn('StorefrontVisibility.observeCandidates')(function* observe(services) {
      const issued = yield* services.issueGuestContext(owners);
      const subject = yield* decode(AssortmentGuestPurchaseContextSchema, {
        guestEvidence: { evidenceRef: issued, ownerModuleId: 'commerce.assortment' },
        kind: 'GUEST_PURCHASE_CONTEXT',
      });
      const candidateRequest = { ...references, subject };
      return { candidateRequest, sets: yield* services.readCandidates(candidateRequest), subject };
    }),
  );

type Observed = Effect.Success<ReturnType<typeof observeCandidates>>;

export const sameSets = (observed: Observed['sets'], current: Observed['sets']) =>
  observed.length === current.length &&
  current.every(
    (set, index) =>
      set.completeness.evidence.proof.evidenceRef.resourceId ===
      observed[index]?.completeness.evidence.proof.evidenceRef.resourceId,
  );

/**
 * The set is read again and every outcome is published, with its evidence, in this one transaction. That read is the
 * final revalidation: no lock holds policy writers back, so a change committed after it belongs to later requests.
 */
const publish = (
  context: StorefrontVisibilityContext,
  attempt: AttemptContext,
  observed: Observed,
  decided: readonly DecidedProduct[],
  purpose: StorefrontVisibilityQuestion['purpose'],
) =>
  context.transaction(
    Effect.fn('StorefrontVisibility.publish')(function* publishOutcomes(services) {
      const sets = yield* services.readCandidates(observed.candidateRequest);
      // A changed set may now apply a rule to a Product that had none, so it discards the whole attempt too.
      if (!sameSets(observed.sets, sets)) {
        return false;
      }
      const stable = yield* Effect.forEach(
        decided,
        (item) => {
          const fresh = sets[item.index];
          return fresh === undefined
            ? Effect.succeed(false)
            : publishable(attempt, { ...item, productRef: item.request.productRef }, fresh);
        },
        { concurrency: 1 },
      );
      if (stable.includes(false)) {
        return false;
      }
      if (purpose === 'DETAIL') {
        yield* Effect.forEach(decided, ({ decision, request }) => services.persistEvidence({ decision, request }), {
          concurrency: 1,
          discard: true,
        });
      }
      return true;
    }),
  );

/** `None` when a material owner fact or set changed under the attempt, which then publishes nothing. */
const evaluateOnce = Effect.fn('StorefrontVisibility.evaluateOnce')(function* evaluateOnce(
  context: StorefrontVisibilityContext,
  storefront: Storefront,
  { marketId, productIds, purpose }: StorefrontVisibilityQuestion,
) {
  const operationTime = yield* trustedNow;
  const established = yield* establishOwners(context, storefront, operationTime, marketId);
  if (Result.isFailure(established)) {
    return Option.some(established.failure);
  }
  const owners = established.success;
  // The applicable rules do not depend on the Product, so a page without one is held to the same configuration.
  const observedIds = productIds.length === 0 ? [NO_PRODUCT_ID] : productIds;
  const references = yield* attemptReferences(storefront, operationTime, owners, observedIds);
  const observed = yield* observeCandidates(context, owners, references);
  const [firstSet] = observed.sets;
  // No applicable rule at all is Assortment Missing Configuration, whatever the Product: the request fails whole.
  if (firstSet === undefined || firstSet.candidates.length === 0) {
    return yield* unavailable('No Current Assortment visibility configuration applies in this context');
  }
  if (productIds.length === 0) {
    return Option.some<StorefrontVisibilityAnswer>({
      disclosableProductIds: [],
      kind: 'EVALUATED',
      marketId: owners.marketResourceId,
    });
  }
  const categoryMaterial = firstSet.candidates.some(({ selector }) => selector.kind === 'CATEGORY');
  const classified = yield* classify(context, operationTime, productIds);
  if (categoryMaterial && classified.observation.classification.state !== 'PROVEN') {
    return yield* unavailable('Catalog cannot prove the classification a CATEGORY rule depends on');
  }
  const attempt: AttemptContext = {
    operationTime,
    owners,
    subject: observed.subject,
    trustedContext: references.trustedContext,
  };
  const decisions = yield* Effect.forEach(
    productIds.map((productId, index) => ({ index, productId })),
    ({ index, productId }) => {
      const productRef = references.productRefs[index];
      const set = observed.sets[index];
      return productRef === undefined || set === undefined
        ? Effect.fail(unverifiable())
        : decideProduct(attempt, { categoryMaterial, classified, index, productId, productRef, set });
    },
    { concurrency: 1 },
  );
  const decided = decisions.flatMap(Option.toArray);

  // Independent re-reads after every decision was made; all of them still precede the publishing transaction.
  const stillCurrent = yield* Effect.all(
    [
      ownersStillCurrent(context, storefront, operationTime, marketId, owners),
      classificationStillCurrent(context, classified.observation),
    ],
    { concurrency: 2 },
  );
  if (stillCurrent.includes(false)) {
    return Option.none<StorefrontVisibilityAnswer>();
  }
  if (!(yield* publish(context, attempt, observed, decided, purpose))) {
    return Option.none<StorefrontVisibilityAnswer>();
  }
  const eligible = decided.filter(({ decision }) => decision.outcome === 'ELIGIBLE');
  if (purpose === 'DISCOVERY') {
    yield* Effect.forEach(eligible, (item) => discoveryInclusion(attempt, item), { concurrency: 1, discard: true });
  }
  return Option.some<StorefrontVisibilityAnswer>({
    disclosableProductIds: eligible.map(({ productId }) => productId),
    kind: 'EVALUATED',
    marketId: owners.marketResourceId,
  });
});

/**
 * Current anonymous Product VISIBILITY for the verified storefront. An answer rests only on owner facts and sets that
 * were complete, Current and finally revalidated; everything else fails the whole request or leaves a Product out.
 */
export const evaluateStorefrontVisibility = Effect.fn('StorefrontVisibility.evaluate')(function* evaluate(
  context: StorefrontVisibilityContext,
  question: StorefrontVisibilityQuestion,
) {
  const storefront = yield* anonymousStorefront(context.scope);
  const attempt = evaluateOnce(context, storefront, question).pipe(
    Effect.catchTags({
      AssortmentDependencyFailureError: (cause) => Effect.fail(unverifiable(cause)),
      AssortmentPolicyPersistenceUnavailable: (cause) => Effect.fail(unavailable(cause.reason, cause)),
      SchemaError: (cause) => cause.pipe(unverifiable, Effect.fail),
    }),
  );
  const answer = yield* attempt.pipe(Effect.repeat({ times: MAXIMUM_ATTEMPTS - 1, until: Option.isSome }));
  return yield* Option.match(answer, {
    onNone: () => Effect.fail(unavailable('Anonymous visibility facts did not stabilise')),
    onSome: Effect.succeed,
  });
});

export interface PublicStorefrontVisibilityQuestion {
  readonly marketId?: string | undefined;
  readonly productId: StorefrontVisibilityProductId;
  /** Also asks whether anyone may buy this Variant, or one whole pack of it. */
  readonly purchase?: StorefrontProductVisibilityRequest['purchase'];
}

export type PublicStorefrontVisibilityAnswer =
  | Readonly<{ kind: 'MARKET_SELECTION_REQUIRED' | 'MARKET_UNAVAILABLE' | 'NOT_DISCLOSABLE' }>
  | Readonly<{
      kind: 'DISCLOSABLE';
      marketId: string;
      purchase?: Extract<PublicationDisclosureResponse, { readonly kind: 'purchase' }>['outcome'];
    }>;

const publicAnswer = (answer: PublicStorefrontVisibilityAnswer) => answer;

/** One publication question about one Product over the company's SHARED rules as they are now. */
const publicRuleAnswer = Effect.fnUntraced(function* answer(
  context: StorefrontVisibilityContext,
  storefront: Storefront,
  observedAt: DateTime.Utc,
  productId: StorefrontVisibilityProductId,
  question: PublicationDisclosureRequest,
) {
  const request = yield* decode(Schema.toType(PublicationDisclosureRequestSchema), question);
  const state = yield* context.transaction((services) =>
    services.readPublicRules([storefront.legalEntityId], observedAt, publicationRulePurpose(request)),
  );
  const classification =
    publicationProductsToClassify(request, state).length === 0
      ? undefined
      : (yield* classify(context, observedAt, [productId])).observation;
  return yield* publicationDisclosureAnswer({
    classification,
    observedAt,
    request,
    state,
    tenantId: storefront.tenantId,
  });
});

const publicVisibilityOnce = Effect.fnUntraced(function* evaluate(
  context: StorefrontVisibilityContext,
  { marketId, productId, purchase }: PublicStorefrontVisibilityQuestion,
) {
  const storefront = yield* anonymousStorefront(context.scope);
  const observedAt = yield* trustedNow;
  const application = yield* currentApplication(context, storefront, observedAt, 'B2B');
  if (application.outcome !== 'CURRENT' || application.publicPublicationChannels?.includes('B2B') !== true) {
    return yield* refused('The storefront application does not state its B2B Channel as public');
  }
  const market = yield* resolveMarket(context, storefront, observedAt, marketId, 'B2B');
  if (market.outcome === 'MARKET_SELECTION_REQUIRED') {
    return publicAnswer({ kind: 'MARKET_SELECTION_REQUIRED' });
  }
  if (
    market.outcome === 'MARKET_NOT_ACTIVE' ||
    market.outcome === 'MARKET_NOT_ALLOWED_FOR_STOREFRONT' ||
    market.outcome === 'MARKET_NOT_ALLOWED_FOR_SUBJECT_OR_CHANNEL'
  ) {
    return publicAnswer({ kind: 'MARKET_UNAVAILABLE' });
  }
  const resolved = marketFacts(market, storefront, marketId, 'B2B');
  if (Option.isNone(resolved)) {
    return yield* unavailable('The Commerce Market could not be established');
  }
  const { marketResourceId } = resolved.value;
  const { storefrontApplicationId } = application;
  if (storefrontApplicationId === undefined) {
    return yield* unavailable('The Storefront Application could not be identified');
  }
  const asked = {
    channel: 'B2B' as const,
    scopes: [{ marketId: marketResourceId, sellingLegalEntityId: storefront.legalEntityId }],
    storefrontApplicationId,
  };
  const ask = (question: PublicationDisclosureRequest) =>
    publicRuleAnswer(context, storefront, observedAt, productId, question);
  const answer = yield* ask({ ...asked, kind: 'products', productIds: [productId] });
  if (answer.kind !== 'products') {
    return yield* unavailable('Public Product visibility cannot be verified');
  }
  if (answer.products[0]?.outcome !== 'DISCLOSED') {
    return publicAnswer({ kind: 'NOT_DISCLOSABLE' });
  }
  const disclosable = { kind: 'DISCLOSABLE', marketId: marketResourceId } as const;
  if (purchase === undefined) {
    return publicAnswer(disclosable);
  }
  const bought = yield* ask({ ...asked, ...purchase, kind: 'purchase', productId });
  if (bought.kind !== 'purchase') {
    return yield* unavailable('Public purchase eligibility cannot be verified');
  }
  return publicAnswer({ ...disclosable, purchase: bought.outcome });
});

/**
 * Whether anyone may see one Product on the application's public B2B Channel. Only the SHARED rules of the company
 * answer, as they do for what is published (D27, ADR-0038 proposed amendment): no Guest context is made up, no
 * customer, Customer Group or Counterparty takes part, and no Decision Evidence about a buyer is recorded.
 */
export const evaluatePublicStorefrontVisibility = Effect.fn('StorefrontVisibility.evaluatePublic')(function* evaluate(
  context: StorefrontVisibilityContext,
  question: PublicStorefrontVisibilityQuestion,
) {
  return yield* publicVisibilityOnce(context, question).pipe(
    Effect.catchTag('AssortmentPolicyPersistenceUnavailable', (cause) => Effect.fail(unavailable(cause.reason, cause))),
  );
});
