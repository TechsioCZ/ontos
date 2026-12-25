import type { AcceptedCommercial } from '../../shared/domain/accepted-commercial.ts';
import type { AcceptedPurchase } from '../../shared/domain/accepted-purchase.ts';
import { Effect, Predicate, Schema } from 'effect';
import { DirectOrderLineSchema } from '../../shared/domain/order-staff-record.ts';
import { OrderCommitmentRejected } from '../../shared/domain/order-commitment.ts';

export const shippingChargeOf = (delivery: NonNullable<AcceptedCommercial['delivery']>) => {
  const { amountBasis, displayBasis, displayMinor, price } = delivery;
  return { ...price, amountBasis, displayBasis, displayMinor };
};

const invalid = () =>
  new OrderCommitmentRejected({
    code: 'order_commitment_unavailable',
    reason: 'Accepted Order binding is unavailable',
  });

export const directOrderFacts = Effect.fn('AcceptedOrder.directFacts')(function* directOrderFacts({
  commercial,
  purchase,
}: {
  commercial: AcceptedCommercial;
  purchase: AcceptedPurchase;
}) {
  const { buyer, deliveryDestination } = purchase;
  const destination =
    deliveryDestination.result === 'DELIVERY_DESTINATION_RESOLVED' ? deliveryDestination.destination : undefined;
  const tax = commercial.tax.result;
  if (!Predicate.isTagged(tax, 'FINALIZED')) {
    return yield* invalid();
  }
  const { decision, result } = tax.handoff.outcome;
  const prices = new Map<string, AcceptedCommercial['pricing']['lines'][number]>(
    commercial.pricing.lines.map((price) => [price.occurrenceId, price]),
  );
  if (prices.size !== commercial.pricing.lines.length || prices.size !== purchase.lines.length) {
    return yield* invalid();
  }
  const lines = yield* Effect.forEach(
    purchase.lines,
    Effect.fn('AcceptedOrder.line')(function* projectLine(line: AcceptedPurchase['lines'][number]) {
      const price = prices.get(line.occurrenceId);
      if (
        price === undefined ||
        price.selectionId !== line.selectionId ||
        price.selectionRevision !== line.selectionRevision
      ) {
        return yield* invalid();
      }
      const { amount, currencyCode } = price.publishedLineValue;
      const taxUnits = decision.units.flatMap(({ taxableSupplyUnit, treatment }) => {
        if (taxableSupplyUnit.mapping.occurrenceId !== line.occurrenceId) {
          return [];
        }
        const unit = { unitId: taxableSupplyUnit.unitId };
        return ['ratePercent' in treatment ? { ...unit, ratePercent: treatment.ratePercent } : unit];
      });
      return yield* Schema.decodeUnknownEffect(DirectOrderLineSchema)({
        ...line,
        pricingLineRef: price.pricingLineRef,
        publishedLineValue: { amount, currency: currencyCode },
        taxUnits,
      });
    }),
    { concurrency: 1 },
  );
  const target =
    destination?.kind === 'PICKUP'
      ? { kind: destination.kind, pickup: { id: destination.place.id, revision: destination.place.revision } }
      : { kind: destination?.kind ?? 'DELIVERY_NOT_REQUIRED' };
  const facts = {
    delivery:
      commercial.delivery === null
        ? target
        : { ...target, method: commercial.delivery.method, shippingCharge: shippingChargeOf(commercial.delivery) },
    invoiceAddress: purchase.invoiceRecipient.address,
    lines,
    payable: commercial.payable,
    paymentMethod: commercial.payment.method,
    purchaseTaxTotal: result.purchaseTaxTotal,
    purchaseValue: commercial.purchaseValue.monetaryAmount,
    storefrontId: purchase.storefrontId,
  };
  const addressed = destination?.kind === 'POSTAL' ? { ...facts, deliveryAddress: destination.address } : facts;
  return buyer.kind === 'COUNTERPARTY'
    ? {
        ...addressed,
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId: buyer.counterpartyId,
          resourceType: 'party.registry.counterparty',
          tenantId: purchase.tenantId,
        },
      }
    : addressed;
});
