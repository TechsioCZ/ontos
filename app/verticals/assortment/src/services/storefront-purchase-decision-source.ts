import { StorefrontVisibilityProductIdSchema } from '@app/assortment-storefront-contracts/storefront-visibility';
import type {
  StorefrontPurchaseEligibilityAnswer,
  StorefrontPurchaseEligibilityItem,
  StorefrontPurchaseEligibilityRequest,
} from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import { SelectionStockMeaningAnswerSchema } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type {
  SelectionStockMeaningAnswer,
  selectionStockMeaningOperation,
} from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { ReadHandlerUnavailable, ReadServiceFactory } from '@app/core-runtime';
import { trustedNow, trustedNowAtLatest } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { DeclaredCall } from '@app/core-runtime/sdk';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { Array as Arr, DateTime, Effect, Option, Order, Result, Schema } from 'effect';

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
import type { AssortmentCategoryClassification } from '../../shared/domain/ports/owner-evidence.ts';
import { assortmentGuestPurchaseEvidenceForScope } from './decision-evidence.repository.ts';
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
  readonly prepareEvidence: ReturnType<typeof assortmentGuestPurchaseEvidenceForScope>['prepare'];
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
    prepareEvidence: assortmentGuestPurchaseEvidenceForScope(transaction, scope).prepare,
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
const INDETERMINATE: StorefrontPurchaseEligibilityAnswer = { outcome: 'INDETERMINATE' };
/** The item's own facts cannot be established now. */
const UNAVAILABLE: StorefrontPurchaseEligibilityAnswer = { outcome: 'UNAVAILABLE' };

/** How many items Catalog is asked about at once when it answers no set of them. */
const ITEMS_ASKED_ALONE_AT_ONCE = 4;

/** One item of the set, known by its place in the request. */
interface Asked {
  readonly index: number;
  readonly item: StorefrontPurchaseEligibilityItem;
}

/**
 * What one step leaves an item with: what its next step needs, its answer, or `None` when a fact it rests on changed
 * and it has to be decided again.
 */
type Step<Next> = Result.Result<Next, Option.Option<StorefrontPurchaseEligibilityAnswer>>;
const goesOn = <Next>(next: Next): Step<Next> => Result.succeed(next);
const isAnswered = (answer: StorefrontPurchaseEligibilityAnswer): Step<never> => Result.fail(Option.some(answer));
const HAS_CHANGED: Step<never> = Result.fail(Option.none());

type Answers = Map<number, StorefrontPurchaseEligibilityAnswer>;

/**
 * Takes each open item one step further and keeps the answers of those that end here. A fact that is the item's own
 * and cannot be established ends that item alone; nothing about it reaches another.
 */
const takeStep =
  (answers: Answers) =>
  <Open extends Asked, Next>(
    open: readonly Open[],
    step: (asked: Open) => Effect.Effect<Step<Next>, ReadHandlerUnavailable>,
  ): Effect.Effect<readonly Next[]> =>
    Effect.forEach(
      open,
      Effect.fnUntraced(function* takeOne(asked) {
        const taken = yield* step(asked).pipe(
          Effect.catchTag('ReadHandlerUnavailable', ({ reason }) =>
            Effect.logWarning('Anonymous purchase eligibility of one Selection is unavailable', { reason }).pipe(
              Effect.as(isAnswered(UNAVAILABLE)),
            ),
          ),
        );
        if (Result.isSuccess(taken)) {
          return [taken.success];
        }
        if (Option.isSome(taken.failure)) {
          answers.set(asked.index, taken.failure.value);
        }
        return [];
      }),
      { concurrency: 1 },
    ).pipe(Effect.map((next) => next.flat()));

/** Only a plain Variant has a published Catalog meaning, so only a plain Variant is ever decided. */
const isPlainVariant = ({
  configuration,
  packageOption,
  setComposition,
}: StorefrontPurchaseEligibilityItem['selection']) =>
  configuration === undefined && packageOption === undefined && setComposition === undefined;

type Stated = Extract<SelectionStockMeaningAnswer, { readonly outcome: 'STATED' }>;

const liveAt = ({ assessedAt, validUntil }: Stated, now: DateTime.Utc) =>
  DateTime.isLessThanOrEqualTo(DateTime.makeUnsafe(assessedAt), now) &&
  (validUntil === undefined || DateTime.isLessThan(now, DateTime.makeUnsafe(validUntil)));

/** What Catalog answered about each item of one question, by the item's place in the request. */
type Meanings = ReadonlyMap<number, SelectionStockMeaningAnswer>;

/**
 * Asks Catalog now about all of these items, in one call. Only an answer is shared: when Catalog answers nothing, or
 * not one answer per item, each is asked about alone and keeps what is said of it. Nothing is kept for later.
 */
const askMeanings = Effect.fn('StorefrontPurchase.askMeanings')(function* askMeanings(
  context: StorefrontPurchaseContext,
  asked: readonly Asked[],
): Effect.fn.Return<Meanings> {
  const ask = Effect.fnUntraced(function* ask(part: readonly Asked[]) {
    const answer = callAnswer(yield* context.call('selectionMeaning', { items: part.map(({ item }) => item) }));
    return Option.isSome(answer) && answer.value.answers.length === part.length
      ? Option.some(
          Arr.zip(
            part.map(({ index }) => index),
            answer.value.answers,
          ),
        )
      : Option.none();
  });
  if (asked.length === 0) {
    return new Map();
  }
  const together = yield* ask(asked);
  if (Option.isSome(together) || asked.length === 1) {
    return new Map(Option.getOrElse(together, () => []));
  }
  const alone = yield* Effect.forEach(asked, (one) => ask([one]), { concurrency: ITEMS_ASKED_ALONE_AT_ONCE });
  return new Map(Arr.getSomes(alone).flat());
});

/** Catalog owns the opaque meaning identity for the exact Selection, Unit and Quantity requested. */
const statedMeaning = Effect.fn('StorefrontPurchase.statedMeaning')(function* statedMeaning(
  meanings: Meanings,
  { index }: Asked,
) {
  const answer = meanings.get(index);
  if (answer === undefined || answer.outcome === 'NOT_FOUND' || answer.outcome === 'UNAVAILABLE') {
    return yield* unavailable('Catalog did not answer for the Selection');
  }
  const statement = yield* decode(SelectionStockMeaningAnswerSchema, answer);
  if (statement.outcome !== 'STATED') {
    return Option.none<Stated>();
  }
  if (!liveAt(statement, yield* trustedNowAtLatest.pipe(Effect.mapError(unverifiable)))) {
    return yield* unavailable('Catalog did not provide a current Selection meaning');
  }
  return Option.some(statement);
});

/** The same opaque meaning resting on the same Catalog revisions, whenever each was assessed. */
const sameMeaning = (initial: Stated, final: Stated) =>
  initial.exactSelectionMeaning.id === final.exactSelectionMeaning.id &&
  initial.sourceRevisionRefs.length === final.sourceRevisionRefs.length &&
  initial.sourceRevisionRefs.every((ref, index) => ref === final.sourceRevisionRefs[index]);

/** An item Catalog states a meaning of. */
interface Opened extends Asked {
  readonly selection: AssortmentCatalogSelection;
  readonly stated: Stated;
}

const openItem = Effect.fn('StorefrontPurchase.openItem')(function* openItem(
  meanings: Meanings,
  asked: Asked,
): Effect.fn.Return<Step<Opened>, ReadHandlerUnavailable> {
  const { item } = asked;
  if (!isPlainVariant(item.selection)) {
    return isAnswered(INDETERMINATE);
  }
  const stated = yield* statedMeaning(meanings, asked);
  if (Option.isNone(stated)) {
    return isAnswered(INDETERMINATE);
  }
  const { productRef, variantRef } = item.selection;
  const selection = yield* decode(AssortmentCatalogSelectionSchema, {
    configuration: { kind: 'NONE' },
    productRef,
    variantKind: 'ATOMIC',
    variantRef,
  });
  return goesOn({ ...asked, selection, stated: stated.value });
});

/** Opens each item with what Catalog states of it now. Catalog is not asked about one it publishes no meaning for. */
const openItems = (context: StorefrontPurchaseContext, asked: readonly Asked[], ended: Answers) =>
  askMeanings(
    context,
    asked.filter(({ item }) => isPlainVariant(item.selection)),
  ).pipe(Effect.flatMap((meanings) => takeStep(ended)(asked, (one) => openItem(meanings, one))));

/** What all items of one attempt rest on: the verified storefront, its owner facts and one browse context. */
interface Attempt {
  readonly operationTime: DateTime.Utc;
  readonly owners: AssortmentGuestBrowseFacts;
  readonly subject: AssortmentGuestPurchaseContext;
  readonly trustedContext: AssortmentTrustedCommerceContext;
}

/** An item with its complete rule set and, when a CATEGORY rule could apply, its own classification. */
interface Observed extends Opened {
  readonly classification: Option.Option<AssortmentCategoryClassification>;
  readonly set: AssortmentCompleteOrdinaryCandidateSetV1;
}

interface Decided extends Observed {
  readonly decision: Extract<AssortmentGovernedDecision, { readonly outcome: 'ELIGIBLE' | 'INELIGIBLE' }>;
  readonly request: AssortmentPurchaseRequest;
}

type ClassifiedProducts = Effect.Success<ReturnType<typeof classify>>;

/** The Catalog classification a CATEGORY rule depends on, for one item out of the classified Products. */
const classificationOf = Effect.fn('StorefrontPurchase.classificationOf')(function* classificationOf(
  { observation, products }: ClassifiedProducts,
  { selection: { productRef } }: Opened,
) {
  const product = products.get(productRef.resourceId);
  const { classification: proof } = observation;
  if (proof.state !== 'PROVEN' || product === undefined || product.status !== 'CLASSIFIED') {
    return yield* unavailable('Catalog cannot prove the classification a CATEGORY rule depends on');
  }
  return yield* guestCategoryClassification({
    ancestries: product.ancestries,
    directCategories: product.directCategories,
    ownerRevision: proof.completeness.ownerRevision,
    productRef,
  }).pipe(Effect.mapError(unverifiable));
});

/**
 * Whether the classification these items were decided on is still Current. Only their Products are verified: what
 * became of the Product of an item that has its answer concerns none of them.
 */
const classificationsStillCurrent = (
  context: StorefrontPurchaseContext,
  classified: Option.Option<ClassifiedProducts>,
  decided: readonly Decided[],
) =>
  Option.match(classified, {
    onNone: () => Effect.succeed(true),
    onSome: ({ observation }) => {
      const material = new Set<string>(decided.map(({ selection }) => selection.productRef.resourceId));
      return classificationStillCurrent(context, {
        ...observation,
        products: observation.products.filter(({ productRef }) => material.has(productRef.resourceId)),
      });
    },
  });

/**
 * One Selection through the ordinary resolver. It stays undecided when no rule applies to it or the applicable rules
 * conflict: neither makes it purchasable, and neither is an authoritative refusal.
 */
const decide = Effect.fn('StorefrontPurchase.decide')(function* decide(
  attempt: Attempt,
  observed: Observed,
): Effect.fn.Return<Step<Decided>, ReadHandlerUnavailable> {
  const { classification, selection, set } = observed;
  const { subject, trustedContext } = attempt;
  const resolved = yield* resolveGuestDecision({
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
  return Option.match(resolved, {
    onNone: () => isAnswered(INDETERMINATE),
    onSome: ({ decision, request }) => goesOn({ ...observed, decision, request }),
  });
});

/** What the decision rests on: Catalog's revisions, the participating rules and the proof of the complete set. */
const revisionRefs = ({ decision, set, stated }: Decided): readonly [string, ...string[]] => {
  const [first, ...catalog] = stated.sourceRevisionRefs;
  return [
    first,
    ...new Set([
      ...catalog,
      ...(decision.evidence.candidates ?? []).flatMap(({ bindingRef, ruleRevision }) =>
        [bindingRef, ruleRevision.sourceRef].map((ref) => `${ref.resourceType}:${ref.resourceId}`),
      ),
      `commerce.assortment.decision-set:${set.completeness.evidence.proof.evidenceRef.resourceId}`,
    ]),
  ];
};

interface Restated extends Decided {
  /** What Catalog stated once the decision was made. */
  readonly final: Stated;
}

/** What Catalog states of a decided item now; an item it states anything else of has to be decided again. */
const restate = (finals: Meanings, item: Decided) =>
  statedMeaning(finals, item).pipe(
    Effect.map(
      Option.match({
        onNone: (): Step<Restated> => HAS_CHANGED,
        onSome: (final) => (sameMeaning(item.stated, final) ? goesOn({ ...item, final }) : HAS_CHANGED),
      }),
    ),
  );

/**
 * One order for every request that records the same decisions. Two requests that first record them at the same time
 * wait for each other's rows; in any other order each could hold what the other waits for.
 */
const inRecordingOrder = Order.mapInput(
  Order.String,
  ({ selection: { productRef, variantRef } }: Restated) => `${productRef.resourceId}/${variantRef.resourceId}`,
);

/** The last gate of one decision, over the rules as the publishing transaction reads them, and its record. */
const publishItem = Effect.fn('StorefrontPurchase.publishItem')(function* publishItem(
  { prepareEvidence }: StorefrontPurchaseServices,
  attempt: Attempt,
  item: Restated,
  fresh: Observed['set'] | undefined,
) {
  const { decision, final, request, selection, set, stated } = item;
  if (fresh === undefined || !sameSets([set], [fresh])) {
    return HAS_CHANGED;
  }
  const [holds, record] = yield* Effect.all(
    [
      publishable(attempt, { ...item, productRef: selection.productRef }, fresh),
      prepareEvidence({ constituent: request.constituent, decision, request }),
    ],
    { concurrency: 1 },
  ).pipe(Effect.mapError(unverifiable));
  const now = yield* trustedNowAtLatest.pipe(Effect.mapError(unverifiable));
  return holds && liveAt(stated, now) && liveAt(final, now) ? goesOn({ item, record }) : HAS_CHANGED;
});

/** Appends the evidence of an item that passed its gate. A failure here ends the transaction for every item in it. */
const recordItem = ({ item, record }: Result.Result.Success<Effect.Success<ReturnType<typeof publishItem>>>) =>
  record.append().pipe(Effect.map(({ evidenceRef }) => ({ evidenceRef, item })));

/**
 * One attempt at the open items, which adds the answers it reaches. An item left without one met a changed owner fact
 * or set and has to be decided again. A fact all items share that cannot be established fails the attempt.
 */
const evaluateOnce = Effect.fn('StorefrontPurchase.evaluateOnce')(function* evaluateOnce(
  context: StorefrontPurchaseContext,
  marketId: StorefrontPurchaseEligibilityRequest['marketId'],
  asked: readonly Asked[],
  answers: Answers,
) {
  const each = takeStep(answers);
  const storefront = yield* anonymousStorefront(context.scope);
  const operationTime = yield* trustedNow.pipe(Effect.mapError(unverifiable));
  // Registry, Market and Catalog are asked at once: no question needs another owner's answer. Their answers are judged
  // in one fixed order, so what Catalog says counts only for a storefront and Market that are served; and each is asked
  // again after the decisions.
  const ended: Answers = new Map();
  const [ownersAnswer, openedAnswer] = yield* Effect.all(
    [
      Effect.exit(establishOwners(context, storefront, operationTime, marketId)),
      Effect.exit(openItems(context, asked, ended)),
    ],
    { concurrency: 2 },
  );
  const established = yield* ownersAnswer;
  if (Result.isFailure(established)) {
    for (const { index } of asked) {
      answers.set(index, INDETERMINATE);
    }
    return;
  }
  const owners = established.success;
  const opened = yield* openedAnswer;
  for (const [index, answer] of ended) {
    answers.set(index, answer);
  }
  if (opened.length === 0) {
    return;
  }
  const { trustedContext } = yield* attemptReferences(storefront, operationTime, owners, []);

  const { sets, subject } = yield* context.transaction(
    Effect.fn('StorefrontPurchase.observeCandidates')(function* observe(services) {
      const issued = yield* services.issueGuestContext(owners);
      const guest = yield* decode(AssortmentGuestPurchaseContextSchema, {
        guestEvidence: { evidenceRef: issued, ownerModuleId: 'commerce.assortment' },
        kind: 'GUEST_PURCHASE_CONTEXT',
      });
      const selections = opened.map(({ selection }) => selection);
      return {
        sets: yield* services.readCandidates({ selections, subject: guest, trustedContext }),
        subject: guest,
      };
    }),
  );
  const attempt: Attempt = { operationTime, owners, subject, trustedContext };
  // No applicable rule at all is Assortment Missing Configuration: nothing is purchasable until an owner says so.
  const ruled = yield* each(
    opened.map((item, position) => ({ ...item, set: sets[position] })),
    ({ set, ...item }) =>
      Effect.succeed(
        set === undefined || set.candidates.length === 0 ? isAnswered(INDETERMINATE) : goesOn({ ...item, set }),
      ),
  );
  const categoryMaterial = ruled.some(({ set }) => set.candidates.some(({ selector }) => selector.kind === 'CATEGORY'));
  const identified = yield* each(ruled, (item) =>
    categoryMaterial
      ? decode(StorefrontVisibilityProductIdSchema, item.selection.productRef.resourceId).pipe(
          Effect.map((productId) => goesOn({ ...item, productId: Option.some(productId) })),
        )
      : Effect.succeed(goesOn({ ...item, productId: Option.none() })),
  );
  const productIds = [...new Set(identified.flatMap(({ productId }) => Option.toArray(productId)))];
  const classified =
    productIds.length === 0
      ? Option.none<ClassifiedProducts>()
      : Option.some(yield* classify(context, operationTime, productIds));
  const observed = yield* each(identified, ({ productId: _productId, ...item }) =>
    Option.match(classified, {
      onNone: () => Effect.succeed(goesOn({ ...item, classification: Option.none() })),
      onSome: (products) =>
        classificationOf(products, item).pipe(
          Effect.map((classification) => goesOn({ ...item, classification: Option.some(classification) })),
        ),
    }),
  );
  const decided = yield* each(observed, (item) => decide(attempt, item));
  if (decided.length === 0) {
    return;
  }

  // Independent re-reads after every decision was made; all of them still precede the publishing transaction.
  const [ownersCurrent, classificationCurrent, restated] = yield* Effect.all(
    [
      ownersStillCurrent(context, storefront, operationTime, marketId, owners),
      classificationsStillCurrent(context, classified, decided),
      askMeanings(context, decided).pipe(Effect.flatMap((finals) => each(decided, (item) => restate(finals, item)))),
    ],
    { concurrency: 3 },
  );
  if (!ownersCurrent || !classificationCurrent || restated.length === 0) {
    return;
  }
  const publishing = restated.toSorted(inRecordingOrder);

  // The rules are read again and every outcome is published with its evidence in this one transaction. An outcome is an
  // answer only once its evidence is committed.
  const published = yield* context.transaction(
    Effect.fn('StorefrontPurchase.publish')(function* publishOutcomes(services) {
      const selections = publishing.map(({ selection }) => selection);
      const fresh = yield* services.readCandidates({ selections, subject, trustedContext });
      const recorded = yield* Effect.forEach(
        publishing,
        Effect.fnUntraced(function* publishOne(one, position) {
          const ready = yield* each([one], (item) => publishItem(services, attempt, item, fresh[position]));
          return yield* Effect.forEach(ready, recordItem, { concurrency: 1 });
        }),
        { concurrency: 1 },
      );
      return recorded.flat();
    }),
  );
  for (const { evidenceRef, item } of published) {
    answers.set(item.index, {
      decidedAt: operationTime,
      decisionEvidenceId: evidenceRef.resourceId,
      outcome: item.decision.outcome,
      sourceRevisionRefs: revisionRefs(item),
    });
  }
});

/**
 * Current anonymous PURCHASE eligibility of each exact Selection for the verified storefront, in the order asked.
 * ELIGIBLE and INELIGIBLE rest only on an owner's own rule over complete, Current and finally revalidated facts; they
 * are recorded. Without such a rule the answer is INDETERMINATE. Only an item whose facts changed is decided again.
 *
 * A shared fact that cannot be established fails the request while no item has its answer. Afterwards it leaves only
 * the items still open UNAVAILABLE: an answer already reached did not rest on it.
 */
export const evaluateStorefrontPurchaseEligibility = Effect.fn('StorefrontPurchase.evaluate')(function* evaluate(
  context: StorefrontPurchaseContext,
  { items, marketId }: StorefrontPurchaseEligibilityRequest,
) {
  const asked = items.map((item, index): Asked => ({ index, item }));
  const answers: Answers = new Map();
  const attempt = Effect.suspend(() =>
    evaluateOnce(
      context,
      marketId,
      asked.filter(({ index }) => !answers.has(index)),
      answers,
    ),
  );
  yield* attempt.pipe(
    Effect.repeat({ times: MAXIMUM_ATTEMPTS - 1, until: () => answers.size === asked.length }),
    Effect.catchTags({
      AssortmentDependencyFailureError: (cause) => Effect.fail(unverifiable(cause)),
      AssortmentPolicyPersistenceUnavailable: (cause) => Effect.fail(unavailable(cause.reason, cause)),
    }),
    Effect.catch((error) =>
      answers.size === 0
        ? Effect.fail(error)
        : Effect.logWarning('Anonymous purchase facts cannot be verified', { reason: error.reason }),
    ),
  );
  if (answers.size < asked.length) {
    yield* Effect.logWarning('Anonymous purchase eligibility stays open', { items: asked.length - answers.size });
  }
  return asked.map(({ index }) => answers.get(index) ?? UNAVAILABLE);
});
