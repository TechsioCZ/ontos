import { trustedNow } from '@app/core-runtime';
import type { NoAccessQuestions, ReadRunContext } from '@app/core-runtime/sdk/read';
import { DateTime, Effect } from 'effect';
import type { DeliverySources, ServiceRequest, ServiceFacts } from '../domain/delivery-evidence.ts';
import { DeliveryEvidenceUnavailable } from '../domain/delivery-evidence.ts';
import { chargePurchase } from '../domain/offer.ts';
import type { deliveryConfigurationForTransaction } from '../persistence/configuration.ts';
import { checkoutFacts } from './checkout-owners.ts';
import type { checkoutCalls } from './delivery-checkout.read.ts';

export type DeliveryServices = Pick<
  ReturnType<typeof deliveryConfigurationForTransaction>,
  'current' | 'serviceDecision'
>;
export type CheckoutContext = ReadRunContext<DeliveryServices, typeof checkoutCalls, NoAccessQuestions>;

const missing = () => Effect.fail(new DeliveryEvidenceUnavailable({ reason: 'UNAVAILABLE' }));
const fixedService = Effect.fn('Delivery.fixedService')(function* fixedService(
  context: CheckoutContext,
  { configuration, destination, purchase, route, targetRef }: ServiceRequest,
) {
  const { method } = configuration;
  if (method.kind === 'MERCHANT') {
    if (
      method.locationRef === undefined ||
      method.locationRef !== destination.destinationRef ||
      destination.kind !== 'MERCHANT' ||
      destination.pickup === undefined ||
      destination.proposedMethodRef !== method.methodRef ||
      method.transportWeightUnit !== undefined ||
      method.geography.authority !== 'AUTHORIZED_CONFIGURATION' ||
      route !== undefined
    ) {
      return yield* missing();
    }
    return {
      collectionTermsRef: method.revision,
      service: {
        country: destination.country,
        kind: 'FIXED',
        methodRef: method.methodRef,
        purchase: chargePurchase(purchase),
        revision: method.revision,
        sourceRef: destination.sourceRef,
        status: 'SUPPORTED',
        validUntil: Math.min(method.validUntil, destination.validUntil),
      },
      targetRef,
    } satisfies ServiceFacts;
  }
  if (route === undefined || method.transportWeightUnit !== undefined || !method.prepaymentOnly) {
    return yield* missing();
  }
  const decision = yield* context
    .transaction(({ serviceDecision }) => serviceDecision(targetRef, route.routeRef, route.revision))
    .pipe(Effect.mapError((cause) => new DeliveryEvidenceUnavailable({ cause, reason: 'UNAVAILABLE' })));
  if (decision === undefined) {
    return yield* missing();
  }
  const now = yield* trustedNow.pipe(
    Effect.mapError((cause) => new DeliveryEvidenceUnavailable({ cause, reason: 'UNAVAILABLE' })),
    Effect.map(DateTime.toEpochMillis),
  );
  if (decision.observedAt.getTime() > now || decision.validUntil.getTime() <= now) {
    return yield* new DeliveryEvidenceUnavailable({ reason: 'STALE' });
  }
  if (decision.status !== 'SUPPORTED') {
    return yield* new DeliveryEvidenceUnavailable({
      reason: decision.status === 'REJECTED' ? 'RESTRICTED' : 'UNAVAILABLE',
    });
  }
  return {
    collectionTermsRef: method.revision,
    route,
    service: {
      country: destination.country,
      kind: 'FIXED',
      methodRef: method.methodRef,
      purchase: chargePurchase(purchase),
      revision: decision.revision,
      sourceRef: decision.routeRef,
      status: decision.status,
      validUntil: decision.validUntil.getTime(),
    },
    targetRef,
  } satisfies ServiceFacts;
});

// No carrier, payment or SHIPPING entitlement may be inferred from a route or a merchandise proof.
export const adapterEvidence: DeliverySources = {
  checkout: missing,
  collection: missing,
  directory: ({ area, methodRef, storefrontRef }, { providers }) => {
    const routes = providers.filter(
      ({ route }) =>
        route.enabled &&
        route.family === 'DIRECTORY' &&
        route.methodRef === methodRef &&
        route.storefrontId === storefrontRef,
    );
    const route = routes[0]?.route;
    if (routes.length !== 1 || route === undefined || route.kind !== 'PICKUP') {
      return missing();
    }
    const {
      accountRef,
      channel,
      country,
      environment,
      kind,
      legalEntityId,
      marketId,
      serviceRef,
      sourceRef,
      tenantId,
    } = route;
    return Effect.succeed({
      pages: [],
      query: {
        accountRef,
        area,
        channel,
        country,
        environment,
        kind,
        legalEntityId,
        marketId,
        methodRef,
        serviceRef,
        sourceSystem: sourceRef,
        storefrontId: storefrontRef,
        tenantId,
      },
    });
  },
  pickup: missing,
  promotion: missing,
  service: missing,
};
export const ownerEvidence = (context: CheckoutContext): DeliverySources => ({
  ...adapterEvidence,
  checkout: (input) => checkoutFacts(input, context),
  service: (request) => fixedService(context, request),
});
