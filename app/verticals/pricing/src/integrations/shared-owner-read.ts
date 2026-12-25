import type { PricingCurrentMarketEvidenceRequest } from '@app/commerce-market-catalog/api/pricing-current-market-evidence';
import { PricingCurrentMarketEvidenceRequestSchema } from '@app/commerce-market-catalog/api/pricing-current-market-evidence';
import type { CustomerPriceGroupResolutionRequest } from '@app/commerce-customer-context/api/customer-price-group-resolution';
import { CustomerPriceGroupResolutionRequestSchema } from '@app/commerce-customer-context/api/customer-price-group-resolution';
import type { PricingPurchaseContextVerificationRequest } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { PricingPurchaseContextVerificationRequestSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import type { OperationalScope } from '@app/core-runtime';
import { Deferred, Effect, Exit, Option, Schema } from 'effect';

/** Everything that makes one owner question the same question: who asks, under what, for which phase, and what. */
export interface OwnerQuestion<Payload> {
  readonly compositionRevision: string;
  readonly correlation: string;
  readonly payload: Payload;
  readonly phase: 'CONFIRM' | 'EVIDENCE' | 'VERIFY';
  readonly scope: OperationalScope;
}

/** `connect` obtains the credential; `read` then sends the question to the owner. */
export type SharedOwnerRead<Payload, Answer> = <Connection, Failure>(
  question: OwnerQuestion<Payload>,
  connect: Effect.Effect<Connection, Failure>,
  read: (connection: Connection) => Effect.Effect<Answer, Failure>,
) => Effect.Effect<Answer, Failure>;

/** A purchase that shares with nobody. */
const askAlone = <Connection, Answer, Failure>(
  _question: OwnerQuestion<unknown>,
  connect: Effect.Effect<Connection, Failure>,
  read: (connection: Connection) => Effect.Effect<Answer, Failure>,
) => connect.pipe(Effect.flatMap(read));

/**
 * The purchases of one Read put the same question to one owner at nearly the same moment. A question stays open only
 * while its credential is obtained: it closes in the same step that sends it, so every purchase that joined had asked
 * before the owner began to read, and a purchase that asks later asks again. An answer is never kept.
 *
 * Only an answer is shared. When the shared read fails, dies or is interrupted, that outcome belongs to the purchase
 * that sent it, and each of the others puts its own question.
 *
 * Create one per Read. It must not outlive it.
 */
export const openSharedOwnerRead = <Payload, Answer>(
  samePayload: (left: Payload, right: Payload) => boolean,
): SharedOwnerRead<Payload, Answer> => {
  type Shared = Deferred.Deferred<Option.Option<Answer>>;
  const open = new Map<OwnerQuestion<Payload>, Shared>();
  const openedFor = (question: OwnerQuestion<Payload>): Shared | undefined =>
    [...open].find(
      ([asked]) =>
        asked.scope === question.scope &&
        asked.compositionRevision === question.compositionRevision &&
        asked.correlation === question.correlation &&
        asked.phase === question.phase &&
        samePayload(asked.payload, question.payload),
    )?.[1];
  const join = <Failure>(shared: Shared, ask: Effect.Effect<Answer, Failure>) =>
    Deferred.await(shared).pipe(
      Effect.flatMap(Option.match({ onNone: () => ask, onSome: (answer) => Effect.succeed(answer) })),
    );
  return (question, connect, read) => {
    const send = askAlone(question, connect, (connection) => {
      open.delete(question);
      return read(connection);
    });
    // Uninterruptible between opening a question and guarding it, so an opened question always settles.
    return Effect.uninterruptibleMask((restore) => {
      const joined = openedFor(question);
      if (joined !== undefined) {
        return restore(join(joined, askAlone(question, connect, read)));
      }
      const shared: Shared = Deferred.makeUnsafe();
      open.set(question, shared);
      return restore(send).pipe(
        Effect.onExit((exit) => {
          open.delete(question);
          return Deferred.succeed(shared, Exit.isSuccess(exit) ? Option.some(exit.value) : Option.none());
        }),
      );
    });
  };
};

const sameMarketRequest = Schema.toEquivalence(PricingCurrentMarketEvidenceRequestSchema);

/** The questions the final fence puts to owners that know nothing of the selected Variant. */
export interface PricingFenceOwnerReads {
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
  market: askAlone,
  priceGroup: askAlone,
  purchaseContext: askAlone,
};

export const openFenceOwnerReads = (): PricingFenceOwnerReads => ({
  market: openSharedOwnerRead((left, right) => sameMarketRequest({ ...left, requestedAt: right.requestedAt }, right)),
  priceGroup: openSharedOwnerRead(Schema.toEquivalence(CustomerPriceGroupResolutionRequestSchema)),
  purchaseContext: openSharedOwnerRead(Schema.toEquivalence(PricingPurchaseContextVerificationRequestSchema)),
});

/** The same for the evidence of a calculated price, where `requestedAt` is the evaluation's own and does bind. */
export const openEvidenceOwnerReads = () => ({
  market: openSharedOwnerRead<PricingCurrentMarketEvidenceRequest, unknown>(sameMarketRequest),
  priceGroup: openSharedOwnerRead<CustomerPriceGroupResolutionRequest, unknown>(
    Schema.toEquivalence(CustomerPriceGroupResolutionRequestSchema),
  ),
});
