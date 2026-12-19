import { PublicMinimumQuantityRequestSchema } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import type { PublicMinimumQuantityResponse } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import { DateTime, Effect, Layer, Option, Predicate, Schema } from 'effect';

import { OfferQuantitySchema } from '../../domain/items.ts';
import { MinimumQuantityPort } from '../../ports/minimum-quantity.ts';
import type { OfferFactRequest } from '../../ports/offer-fact.ts';
import type { OwnerEvidence } from '../../ports/outcomes.ts';
import { OwnerReadAuthority } from '../authority.ts';
import { askOfferQuantity, unverifiable } from '../catalog/source.ts';
import type { CatalogAnswer, CatalogSourceAsk } from '../catalog/source.ts';
import { catalogAskWith, ownerCallsFor } from '../clients.ts';
import type { OwnerCallAcquirer } from '../clients.ts';

/*
 * The smallest quantity anyone may buy of one offer (#1722, #1731). Customer Context owns the minimum and states it
 * under the SHARED rules alone; the Catalog owns the Unit those rules are stated in, so it is asked for the Unit facts
 * of the offer first. An offer with no permitted quantity is not offered; one is never assumed in its place.
 */

const CONTRACT_VERSION = '1';
const decodeQuantity = Schema.decodeUnknownOption(OfferQuantitySchema);

const evidenceOf = (
  { observedAt, ownerRevision, validUntil }: Exclude<PublicMinimumQuantityResponse, { outcome: 'UNVERIFIABLE' }>,
  catalogValidUntil: string | undefined,
): OwnerEvidence => {
  const [bound] = [validUntil, catalogValidUntil === undefined ? undefined : DateTime.makeUnsafe(catalogValidUntil)]
    .filter(Predicate.isNotUndefined)
    .toSorted(DateTime.Order);
  const stated = {
    contractVersion: CONTRACT_VERSION,
    observedAt,
    owner: 'COMMERCE_CUSTOMER_CONTEXT' as const,
    reference: `commerce.customer-context.api.public-minimum-quantity:${ownerRevision}`.slice(0, 500),
  };
  return bound === undefined ? stated : { ...stated, validUntil: bound };
};

const outcomeOf = (
  request: OfferFactRequest,
  answer: PublicMinimumQuantityResponse,
  catalog: CatalogAnswer<'quantified'>,
) => {
  if (answer.outcome === 'UNVERIFIABLE') {
    return unverifiable('INDETERMINATE', 'Customer Context cannot tell the quantity rules now');
  }
  const evidence = evidenceOf(answer, catalog.validUntil);
  if (answer.outcome === 'NOT_PERMITTED') {
    return { _tag: 'Absent' as const, evidence, reason: 'NOT_SELLABLE' as const };
  }
  const fact = decodeQuantity({ amount: answer.amount, unit: request.selection.quantity.unit });
  return Option.isNone(fact)
    ? unverifiable('INDETERMINATE', 'The permitted quantity is larger than a feed item can carry')
    : { _tag: 'Usable' as const, evidence, value: { answeredFor: request, fact: fact.value } };
};

/** The port over the Catalog's Unit facts and Customer Context's rules. */
export const minimumQuantityPortWith = (ask: CatalogSourceAsk = catalogAskWith(), acquire?: OwnerCallAcquirer) =>
  Layer.succeed(MinimumQuantityPort, {
    minimumQuantity: Effect.fn('CustomerContextMinimum.minimumQuantity')(
      function* minimumQuantity(request: OfferFactRequest) {
        const caller = yield* OwnerReadAuthority;
        if (Option.isNone(caller)) {
          return unverifiable('NOT_ADMITTED', 'The minimum quantity was asked without a caller an owner admits');
        }
        const { scope, selection } = request;
        const catalog = yield* askOfferQuantity(ask, selection);
        const { divisible, packageDefinitionId, step, unitId, unitRuleRevision } = catalog.quantityBasis;
        const offer = {
          channelId: scope.channel,
          commerceMarketId: scope.commercial.marketId,
          productId: selection.productId,
          storefrontId: scope.application.storefrontAppId,
          unit: { divisible, ruleRevision: unitRuleRevision, step, unitId },
          variantId: selection.variantId,
        };
        const question = yield* Schema.decodeUnknownEffect(PublicMinimumQuantityRequestSchema)(
          packageDefinitionId === undefined ? offer : { ...offer, packageDefinitionId },
        ).pipe(
          Effect.catchTag('SchemaError', () =>
            Effect.fail(unverifiable('INDETERMINATE', 'Customer Context cannot be asked about this offer')),
          ),
        );
        const answer = yield* ownerCallsFor(caller.value, acquire)
          .publicMinimumQuantity(question, scope.commercial.sellingLegalEntityId)
          .pipe(
            Effect.tapError(({ failure }) =>
              Effect.logWarning('Customer Context could not be asked').pipe(Effect.annotateLogs({ failure })),
            ),
            Effect.mapError(({ reason }) => unverifiable(reason, 'Customer Context did not answer')),
          );
        return outcomeOf(request, answer, catalog);
      },
      Effect.catchTag(['Absent', 'Unverifiable'], Effect.succeed),
    ),
  });
