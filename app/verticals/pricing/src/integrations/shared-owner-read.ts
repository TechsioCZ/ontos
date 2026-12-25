import type { PricingPurposeEquivalenceQuestion } from '@app/catalog-selection-contracts/pricing-purpose-equivalence';
import type { QuantityBasisCompatibilityQuestion } from '@app/catalog-selection-contracts/quantity-basis-compatibility';
import { CATALOG_PRICING_QUESTIONS_MAXIMUM } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import type { PricingCurrentMarketEvidenceRequest } from '@app/commerce-market-catalog/api/pricing-current-market-evidence';
import { PricingCurrentMarketEvidenceRequestSchema } from '@app/commerce-market-catalog/api/pricing-current-market-evidence';
import type { CustomerPriceGroupResolutionRequest } from '@app/commerce-customer-context/api/customer-price-group-resolution';
import { CustomerPriceGroupResolutionRequestSchema } from '@app/commerce-customer-context/api/customer-price-group-resolution';
import type { PricingPurchaseContextVerificationRequest } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { PricingPurchaseContextVerificationRequestSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import type { OperationalScope } from '@app/core-runtime';
import { Array as Arr, Deferred, Effect, Exit, Option, Schema } from 'effect';

/** Everything that makes one owner question the same question: who asks, under what, for which phase, and what. */
export interface OwnerQuestion<Payload> {
  readonly compositionRevision: string;
  readonly correlation: string;
  readonly payload: Payload;
  readonly phase: 'ATTEMPT' | 'CONFIRM' | 'EVIDENCE' | 'VERIFY';
  readonly scope: OperationalScope;
}

/** `connect` obtains the credential; `read` then sends the question to the owner. */
export type SharedOwnerRead<Payload, Answer> = <Connection, Failure>(
  question: OwnerQuestion<Payload>,
  connect: Effect.Effect<Connection, Failure>,
  read: (connection: Connection) => Effect.Effect<Answer, Failure>,
) => Effect.Effect<Answer, Failure>;

/** The same for an owner that takes several questions in one call: `read` gives one answer per payload, in order. */
export type OwnerSetRead<Payload, Answer> = <Connection, Failure>(
  question: OwnerQuestion<Payload>,
  connect: Effect.Effect<Connection, Failure>,
  read: (
    connection: Connection,
    payloads: Arr.NonEmptyReadonlyArray<Payload>,
  ) => Effect.Effect<readonly Answer[], Failure>,
) => Effect.Effect<Answer, Failure>;

/** A purchase that shares with nobody. */
const askAlone = <Connection, Answer, Failure>(
  _question: OwnerQuestion<unknown>,
  connect: Effect.Effect<Connection, Failure>,
  read: (connection: Connection) => Effect.Effect<Answer, Failure>,
) => connect.pipe(Effect.flatMap(read));

const askSetOfOne = <Payload, Connection, Answer, Failure>(
  question: OwnerQuestion<Payload>,
  connect: Effect.Effect<Connection, Failure>,
  read: (
    connection: Connection,
    payloads: Arr.NonEmptyReadonlyArray<Payload>,
  ) => Effect.Effect<readonly Answer[], Failure>,
) =>
  askAlone(question, connect, (connection) => read(connection, [question.payload])).pipe(
    Effect.flatMap(([only]) =>
      only === undefined ? Effect.die('A question put on its own was not answered') : Effect.succeed(only),
    ),
  );

/** One owner call: the questions it carries, and its answers once it has ended. */
interface OwnerCall<Payload, Answer> {
  readonly first: OwnerQuestion<Payload>;
  readonly payloads: Arr.NonEmptyArray<Payload>;
  readonly settled: Deferred.Deferred<Option.Option<readonly Answer[]>>;
}

interface OwnerCallRules<Payload, Answer> {
  /** Whose answer a further question takes: an earlier one's, its own as the next one, or none when it cannot join. */
  readonly place: (payloads: Arr.NonEmptyReadonlyArray<Payload>, payload: Payload) => number | undefined;
  /** Whether what the owner says in a call that carries several questions answers the one it was said to. */
  readonly stands: (answer: Answer) => boolean;
}

/**
 * The purchases of one Read put their questions to one owner at nearly the same moment. A call stays open only while
 * its credential is obtained: it closes in the same step that sends it, so every purchase that joined had asked before
 * the owner began to read, and a purchase that asks later asks again. An answer is never kept.
 *
 * Only an answer is shared. A call that carried one question and fails, dies or is interrupted leaves that outcome with
 * the purchase that sent it, and each of the others puts its own question. A call that carried several questions and
 * fails or dies says nothing about any of them: everyone then asks alone and keeps what it is told.
 *
 * Create one per Read. It must not outlive it.
 */
const openOwnerCalls = <Payload, Answer>({
  place,
  stands,
}: OwnerCallRules<Payload, Answer>): OwnerSetRead<Payload, Answer> => {
  type Call = OwnerCall<Payload, Answer>;
  const open = new Set<Call>();
  /** Takes the question into an open call and tells which of its answers is the one to it. */
  const join = (question: OwnerQuestion<Payload>) => {
    for (const call of open) {
      const { first, payloads } = call;
      const position =
        first.scope === question.scope &&
        first.compositionRevision === question.compositionRevision &&
        first.correlation === question.correlation &&
        first.phase === question.phase
          ? place(payloads, question.payload)
          : undefined;
      if (position !== undefined) {
        if (position === payloads.length) {
          payloads.push(question.payload);
        }
        return Option.some({ call, position });
      }
    }
    return Option.none();
  };
  /** The answer a call gave at one position, or what the owner says when asked alone if that is none. */
  const answerAt =
    <Failure>({ payloads }: Call, position: number, alone: Effect.Effect<Answer, Failure>) =>
    (answers: Option.Option<readonly Answer[]>) =>
      answers.pipe(
        Option.flatMap(Arr.get(position)),
        Option.filter((answer) => payloads.length === 1 || stands(answer)),
        Option.match({ onNone: () => alone, onSome: Effect.succeed }),
      );
  return (question, connect, read) => {
    const alone = askSetOfOne(question, connect, read);
    // Uninterruptible between opening a call and guarding it, so an opened call always settles.
    return Effect.uninterruptibleMask((restore) => {
      const joined = join(question);
      if (Option.isSome(joined)) {
        const { call, position } = joined.value;
        return restore(Deferred.await(call.settled).pipe(Effect.flatMap(answerAt(call, position, alone))));
      }
      const call: Call = { first: question, payloads: [question.payload], settled: Deferred.makeUnsafe() };
      open.add(call);
      const send = askAlone(question, connect, (connection) => {
        open.delete(call);
        return read(connection, call.payloads);
      });
      return restore(send).pipe(
        Effect.onExit((exit) => {
          open.delete(call);
          return Deferred.succeed(call.settled, Exit.isSuccess(exit) ? Option.some(exit.value) : Option.none());
        }),
        Effect.exit,
        // An interrupted sender asks nothing more: its interruption takes effect where it is restored.
        Effect.flatMap((exit) =>
          restore(
            Exit.isFailure(exit) && call.payloads.length > 1
              ? alone
              : exit.pipe(Effect.map(Option.some), Effect.flatMap(answerAt(call, 0, alone))),
          ),
        ),
      );
    });
  };
};

/** For a question every purchase puts in the same words: one call carries it once, and its answer is everyone's. */
export const openSharedOwnerRead = <Payload, Answer>(
  samePayload: (left: Payload, right: Payload) => boolean,
): SharedOwnerRead<Payload, Answer> => {
  const ask = openOwnerCalls<Payload, Answer>({
    place: ([asked], payload) => (samePayload(asked, payload) ? 0 : undefined),
    stands: () => true,
  });
  return (question, connect, read) => ask(question, connect, (connection) => read(connection).pipe(Effect.map(Arr.of)));
};

/** For questions of one kind that differ: one call carries up to `maximum` of them, each with its own answer. */
export const openOwnerSetRead = <Payload, Answer>(
  maximum: number,
  stands: OwnerCallRules<Payload, Answer>['stands'],
): OwnerSetRead<Payload, Answer> =>
  openOwnerCalls({
    place: ({ length }) => (length < maximum ? length : undefined),
    stands,
  });

/** Catalog could not read its rows, which a set shares, so this says nothing about one question of several. */
const isUnavailable = Schema.is(
  Schema.Struct({ outcome: Schema.Literals(['CATALOG_EQUIVALENCE_UNAVAILABLE', 'UNAVAILABLE']) }),
);

const openCatalogSetRead = <Question>() =>
  openOwnerSetRead<Question, unknown>(CATALOG_PRICING_QUESTIONS_MAXIMUM, (answer) => !isUnavailable(answer));

/** What Catalog said of each question, in the order asked. An answer that is no answer is judged by whoever asked. */
export const catalogAnswers = ({ length }: { readonly length: number }) => {
  const decode = Schema.decodeUnknownEffect(
    Schema.Struct({
      answers: Schema.Array(Schema.Unknown).check(Schema.isMinLength(length), Schema.isMaxLength(length)),
    }),
  );
  return <Failure>(response: Effect.Effect<unknown, Failure>) =>
    response.pipe(
      Effect.flatMap(decode),
      Effect.map(({ answers }) => answers),
    );
};

export const openCatalogQuantityRead = () => openCatalogSetRead<QuantityBasisCompatibilityQuestion>();

interface PricingCatalogReads {
  readonly catalogEquivalence: OwnerSetRead<PricingPurposeEquivalenceQuestion, unknown>;
  readonly catalogQuantity: OwnerSetRead<QuantityBasisCompatibilityQuestion, unknown>;
}

const openCatalogReads = (): PricingCatalogReads => ({
  catalogEquivalence: openCatalogSetRead(),
  catalogQuantity: openCatalogQuantityRead(),
});

const sameMarketRequest = Schema.toEquivalence(PricingCurrentMarketEvidenceRequestSchema);

/** The questions the final fence puts to owners: Catalog's differ by Variant, the others know nothing of it. */
export interface PricingFenceOwnerReads extends PricingCatalogReads {
  /** `requestedAt` is the sender's clock, not part of the question; the answer names the request that was sent. */
  readonly market: SharedOwnerRead<
    PricingCurrentMarketEvidenceRequest,
    { readonly raw: unknown; readonly request: PricingCurrentMarketEvidenceRequest }
  >;
  readonly priceGroup: SharedOwnerRead<CustomerPriceGroupResolutionRequest, unknown>;
  /** The owner is asked about the instant the question is sent; the answer names that instant. */
  readonly purchaseContext: SharedOwnerRead<
    PricingPurchaseContextVerificationRequest,
    { readonly operationTime: string; readonly raw: unknown }
  >;
}

/** For a purchase fenced outside a set. */
export const separateFenceOwnerReads: PricingFenceOwnerReads = {
  catalogEquivalence: askSetOfOne,
  catalogQuantity: askSetOfOne,
  market: askAlone,
  priceGroup: askAlone,
  purchaseContext: askAlone,
};

export const openFenceOwnerReads = (): PricingFenceOwnerReads => ({
  ...openCatalogReads(),
  market: openSharedOwnerRead((left, right) => sameMarketRequest({ ...left, requestedAt: right.requestedAt }, right)),
  priceGroup: openSharedOwnerRead(Schema.toEquivalence(CustomerPriceGroupResolutionRequestSchema)),
  purchaseContext: openSharedOwnerRead(Schema.toEquivalence(PricingPurchaseContextVerificationRequestSchema)),
});

/** The same for the evidence of a calculated price, where `requestedAt` is the evaluation's own and does bind. */
export const openEvidenceOwnerReads = () => ({
  ...openCatalogReads(),
  market: openSharedOwnerRead<PricingCurrentMarketEvidenceRequest, unknown>(sameMarketRequest),
  priceGroup: openSharedOwnerRead<CustomerPriceGroupResolutionRequest, unknown>(
    Schema.toEquivalence(CustomerPriceGroupResolutionRequestSchema),
  ),
});
