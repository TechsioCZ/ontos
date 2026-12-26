import { shippingChargeOf } from './accepted-order-facts.ts';
import { OriginalRecipientBindingSchema } from '@app/communications-contracts/communication-request';
import { Effect, Match, Predicate, Schema } from 'effect';
import { isAcceptedPurchaseValid } from '../../shared/domain/accepted-purchase.ts';
import { commercialTrustOf, isAcceptedCommercialValid } from '../../shared/domain/accepted-commercial.ts';
import { DirectOrderSchema } from '../../shared/domain/direct-order.ts';
import { OrderCommitmentRejected } from '../../shared/domain/order-commitment.ts';
import type { StoredAcceptedOrder } from './accepted-order-read.ts';
import { acceptedOrderOf } from './accepted-order-read.ts';

const PurposeSchema = Schema.Literals(['BILLING', 'PAYMENT', 'FULFILLMENT', 'ERP', 'COMMUNICATIONS']);
type Purpose = typeof PurposeSchema.Type;

interface CurrentGrant {
  readonly allowed: boolean;
  readonly legalEntityId: string;
  readonly orderId: string;
  readonly purpose: Purpose;
  readonly tenantId: string;
}

const unavailable = () =>
  new OrderCommitmentRejected({
    code: 'order_commitment_unavailable',
    reason: 'Accepted Order handoff unavailable',
  });
const unavailableBy = (cause: unknown) => Object.defineProperty(unavailable(), 'cause', { value: cause });

// The caller supplies the current access decision. Submission authority only evidenced the purchase.
export const acceptedOrderHandoff = Effect.fn('AcceptedOrder.handoff')(function* acceptedOrderHandoff(
  row: StoredAcceptedOrder,
  requested: Purpose,
  grant: CurrentGrant | undefined,
) {
  if (
    grant?.allowed !== true ||
    grant.purpose !== requested ||
    grant.tenantId !== row.tenantId ||
    grant.legalEntityId !== row.legalEntityId ||
    grant.orderId !== row.orderId ||
    row.orderNumber.trim() === ''
  ) {
    return yield* unavailable();
  }
  const order = yield* acceptedOrderOf(row);
  if (order.bundleVersion !== 'order-acceptance-bundle.v2') {
    return yield* unavailable();
  }
  const { commercial, purchase } = order.bundle;
  const trust = yield* commercialTrustOf(purchase, 'RETAINED').pipe(Effect.mapError(unavailableBy));
  if (
    !isAcceptedPurchaseValid(purchase) ||
    !isAcceptedCommercialValid(commercial, purchase, order.bundle.orderCommitmentTime, trust)
  ) {
    return yield* unavailable();
  }
  const { delivery, payable, payment } = commercial;
  const { confirmation, deliveryDestination, invoiceRecipient, lines } = purchase;
  const common = {
    acceptedAt: order.acceptedAt,
    legalEntityId: purchase.legalEntityId,
    orderNumber: order.orderNumber,
    orderRef: order.orderRef,
  };
  const target =
    deliveryDestination.result === 'DELIVERY_DESTINATION_RESOLVED' ? deliveryDestination.destination : undefined;
  if (requested === 'COMMUNICATIONS') {
    const { evidence, privacy, recipientId, usedAt } = confirmation;
    const scope = {
      legalEntityId: purchase.legalEntityId,
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: purchase.buyer.profileId,
        resourceType: 'commerce.customer-context.profile',
      },
      storefrontRef: {
        moduleId: 'commerce.storefront-registry',
        resourceId: purchase.storefrontId,
        resourceType: 'commerce.storefront-registry.storefront',
      },
      tenantId: purchase.tenantId,
    };
    const contact = {
      originalContact: {
        contactRef: {
          moduleId: evidence.owner,
          resourceId: evidence.id,
          resourceType: 'commerce.customer-context.contact',
        },
        evidence: { contactRevision: evidence.revision, kind: 'VERSIONED_SNAPSHOT' },
      },
      recipientRef: { moduleId: 'commerce.order', resourceId: recipientId, resourceType: 'commerce.order.orderer' },
      role: 'orderer',
      scope:
        purchase.buyer.kind === 'COUNTERPARTY'
          ? {
              ...scope,
              counterpartyRef: {
                moduleId: 'party.registry',
                resourceId: purchase.buyer.counterpartyId,
                resourceType: 'party.registry.counterparty',
              },
            }
          : scope,
      validAt: usedAt,
    };
    const recipient = yield* Schema.decodeUnknownEffect(Schema.toType(OriginalRecipientBindingSchema))(
      privacy === undefined ? contact : { ...contact, privacy },
    ).pipe(Effect.mapError((cause) => Object.defineProperty(unavailable(), 'cause', { value: cause })));
    // A reference identifies the original recipient. Only Privacy can decide current use.
    return {
      ...common,
      purpose: requested,
      recipient,
      status: privacy === undefined ? 'UNRESOLVED' : 'PRIVACY_DECISION_REQUIRED',
    } as const;
  }
  if (requested === 'PAYMENT') {
    const { paymentAuthorizationId } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ paymentAuthorizationId: DirectOrderSchema.fields.paymentAuthorizationId }),
    )(row.snapshot).pipe(Effect.mapError((cause) => Object.defineProperty(unavailable(), 'cause', { value: cause })));
    return {
      ...common,
      attemptId: row.attemptId,
      authorizationId: paymentAuthorizationId,
      collectionRef: payment.collectionRef,
      method: payment.method,
      methodRef: payment.methodRef,
      methodRevision: payment.methodRevision,
      payable,
      paymentTerms: payment.resolution,
      purpose: requested,
    } as const;
  }
  const result = Match.value(requested).pipe(
    Match.when('BILLING', (purpose) => {
      const tax = commercial.tax.result;
      if (!Predicate.isTagged(tax, 'FINALIZED')) {
        return unavailable();
      }
      return {
        ...common,
        bundleId: row.bundleId,
        invoiceRecipient,
        lines,
        payable,
        paymentTerms: payment.resolution,
        pricing: commercial.pricing,
        purpose,
        shippingCharge: delivery === null ? undefined : shippingChargeOf(delivery),
        source: 'ORDER_SNAPSHOT',
        tax: tax.handoff.outcome,
      } as const;
    }),
    Match.when('FULFILLMENT', (purpose) => {
      if (delivery === null || deliveryDestination.result !== 'DELIVERY_DESTINATION_RESOLVED') {
        return unavailable();
      }
      return {
        ...common,
        collectionRef: delivery.collectionRef,
        lines,
        method: delivery.method,
        offerId: delivery.offerId,
        offerRevision: delivery.offerRevision,
        paymentMethod: payment.method,
        purpose,
        recipient: deliveryDestination.recipient,
        service: delivery.service,
        target,
      } as const;
    }),
    Match.when(
      'ERP',
      (purpose) =>
        ({
          ...common,
          buyerPartyId: purchase.buyer.partyId,
          invoiceAddress: invoiceRecipient.address,
          lines,
          payable,
          prices: commercial.pricing.lines,
          purpose,
          shippingCharge: delivery === null ? undefined : shippingChargeOf(delivery),
          target,
        }) as const,
    ),
    Match.exhaustive,
  );
  if (Schema.is(OrderCommitmentRejected)(result)) {
    return yield* result;
  }
  return result;
});
