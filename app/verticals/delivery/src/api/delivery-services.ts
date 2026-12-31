import type { TransactionAborted } from '@app/core-runtime/sdk';
import { ReadHandlerUnavailable, trustedNow } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor, ReadHandlerContext } from '@app/core-runtime';
import { DateTime, Clock, Effect, Predicate, Schema } from 'effect';
import type { CollectionCapabilityRequest } from '../../shared/apis/collection-capability.ts';
import type { PickupDirectoryRequest } from '../../shared/apis/pickup-directory.ts';
import type { CheckoutRequest, CheckoutResponse } from '../../shared/domain/checkout.ts';
import { ConfigurationSchema } from '../../shared/domain/configuration.ts';
import type { Configuration } from '../../shared/domain/configuration.ts';
import type { PickupQuery } from '../../shared/domain/pickup.ts';
import type { CollectionTarget } from '../../shared/domain/collection.ts';
import { deliveryConfigurationForTransaction } from '../persistence/configuration.ts';
import { checkoutDelivery } from '../domain/checkout.ts';
import type { DeliverySources } from '../domain/delivery-evidence.ts';
import { discoverPickup } from '../domain/pickup.ts';
import { merchantOptions, verifyCollection } from '../domain/collection.ts';
import { permitted, routeFor } from '../domain/offer.ts';

import { ownerEvidence } from './owner-evidence.ts';
import type { CheckoutContext, DeliveryServices } from './owner-evidence.ts';

export const deliveryServices = (transaction: ScopedTransactionExecutor) => {
  const { current, serviceDecision } = deliveryConfigurationForTransaction(transaction);
  // The staff configuration can include test accounts. Customer reads must never use those routes.
  return Effect.succeed({
    current: () =>
      current().pipe(
        Effect.map(({ providers, ...configuration }) => ({
          ...configuration,
          providers: providers.filter(({ route }) => route.environment === 'PRODUCTION'),
        })),
      ),
    serviceDecision,
  });
};
type DeliveryContext = ReadHandlerContext<{
  current: () => Effect.Effect<
    Configuration,
    Effect.Error<ReturnType<DeliveryServices['current']>> | TransactionAborted
  >;
  sources: DeliverySources;
}>;
const unavailable = () =>
  new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Current delivery evidence is unavailable.' });
const load = Effect.fn('Delivery.loadCurrent')(function* load({ scope, services }: DeliveryContext) {
  if (scope.legalEntityId === undefined) {
    return yield* unavailable();
  }
  const configuration = yield* services
    .current()
    .pipe(Effect.mapError((cause) => Object.defineProperty(unavailable(), 'cause', { value: cause })));
  return { configuration, sources: services.sources };
});
const sameConfiguration = Schema.toEquivalence(ConfigurationSchema);
const recheck = Effect.fn('Delivery.recheck')(function* recheck(context: DeliveryContext, before: Configuration) {
  const { configuration } = yield* load(context);
  if (!sameConfiguration(before, configuration)) {
    return yield* unavailable();
  }
  return yield* trustedNow.pipe(Effect.map(DateTime.toEpochMillis));
});
const currentResult = (result: CheckoutResponse, now: number): CheckoutResponse => {
  const expired = { _tag: 'BLOCKED', reason: 'EXPIRED' } as const;
  if ('offers' in result && result.offers.some((item) => item.validUntil <= now)) {
    const issues = result.offers.flatMap(({ methodRef, validUntil }) =>
      validUntil <= now ? [{ methodRef, reason: 'SERVICE', status: 'STALE' } as const] : [],
    );
    return {
      ...result,
      complete: false,
      issues: [...result.issues, ...issues],
      offers: result.offers.filter((item) => item.validUntil > now),
    };
  }
  if (
    ('terms' in result && result.terms !== undefined && result.terms.validUntil <= now) ||
    ('offer' in result && result.offer.validUntil <= now) ||
    ('validUntil' in result && result.validUntil <= now)
  ) {
    return expired;
  }
  return result;
};
const authorized = (
  scope: OperationalScope,
  config: Configuration,
  target: PickupQuery | CollectionTarget,
  family: 'COLLECTION' | 'DIRECTORY',
  now: number,
) => {
  const { method } = config.methods.find((c) => c.method.methodRef === target.methodRef) ?? {};
  if (
    method === undefined ||
    !permitted(method, target) ||
    method.state !== 'CURRENT' ||
    method.validUntil <= now ||
    method.serviceRef !== target.serviceRef ||
    method.kind !== target.kind ||
    !method.countries.includes(target.country) ||
    scope.tenantId !== target.tenantId ||
    scope.legalEntityId !== target.legalEntityId ||
    (scope.trustedStorefrontId !== undefined && scope.trustedStorefrontId !== target.storefrontId)
  ) {
    return false;
  }
  if (method.kind === 'MERCHANT') {
    return !('destinationRef' in target) || method.locationRef === target.destinationRef;
  }
  const route = routeFor(config, method, target, target.country, family, now);
  return (
    route !== undefined &&
    route.accountRef === target.accountRef &&
    route.sourceRef === target.sourceSystem &&
    route.environment === target.environment
  );
};
export const assessDeliveryCheckout = Effect.fn('Delivery.checkout')(function* assessDeliveryCheckout(
  input: CheckoutRequest,
  context: DeliveryContext,
) {
  const { configuration, sources } = yield* load(context);
  const result = yield* checkoutDelivery(
    context.scope,
    input,
    configuration,
    sources,
    yield* trustedNow.pipe(Effect.map(DateTime.toEpochMillis)),
  );
  const now = yield* recheck(context, configuration);
  return { evidence: { resultCount: 1 }, result: currentResult(result, now) };
});
export const readPickupDirectory = Effect.fn('Delivery.directory')(function* readPickupDirectory(
  input: PickupDirectoryRequest,
  context: DeliveryContext,
) {
  const { configuration, sources } = yield* load(context);
  const { trustedStorefrontId } = context.scope;
  const started = yield* Clock.currentTimeMillis;
  if (
    (trustedStorefrontId !== undefined && trustedStorefrontId !== input.storefrontRef) ||
    !configuration.methods.some(
      ({ method }) =>
        method.methodRef === input.methodRef &&
        method.enabled &&
        method.state === 'CURRENT' &&
        method.validUntil > started &&
        method.kind !== 'HOME' &&
        method.scopes.some(
          (s) =>
            s.storefrontId === input.storefrontRef &&
            s.tenantId === context.scope.tenantId &&
            s.legalEntityId === context.scope.legalEntityId,
        ),
    )
  ) {
    return yield* unavailable();
  }
  const { pages, query } = yield* sources
    .directory(input, configuration)
    .pipe(Effect.mapError((cause) => Object.defineProperty(unavailable(), 'cause', { value: cause })));
  const now = yield* recheck(context, configuration);
  if (
    query.storefrontId !== input.storefrontRef ||
    query.methodRef !== input.methodRef ||
    query.area !== input.area ||
    !authorized(context.scope, configuration, query, 'DIRECTORY', now)
  ) {
    return yield* unavailable();
  }
  const directory = discoverPickup(query, pages, now);
  const location = configuration.methods.find((item) => item.method.methodRef === query.methodRef)?.method.locationRef;
  const candidates =
    query.kind === 'MERCHANT'
      ? directory.candidates.filter((p) => p.destinationRef === location)
      : directory.candidates;
  const result = {
    ...directory,
    candidates,
    complete: directory.complete && candidates.length === directory.candidates.length,
  };
  return { evidence: { resultCount: result.candidates.length }, result };
});
const collectionMethod = (
  scope: OperationalScope,
  configuration: Configuration,
  input: CollectionCapabilityRequest,
  target: CollectionTarget,
  chargeRef: string,
  now: number,
) => {
  if (
    !authorized(scope, configuration, target, 'COLLECTION', now) ||
    input.chargeRef !== chargeRef ||
    input.purchaseRef !== target.purchaseRef ||
    input.offerRef !== target.offerRef ||
    input.offerRevision !== target.offerRevision ||
    input.amountMinor !== target.amountMinor ||
    input.currency !== target.currency
  ) {
    return false;
  }
  return configuration.methods.find((item) => item.method.methodRef === target.methodRef) ?? false;
};
export const readCollectionCapability = Effect.fn('Delivery.collection')(function* readCollectionCapability(
  input: CollectionCapabilityRequest,
  context: DeliveryContext,
) {
  const { configuration, sources } = yield* load(context);
  if (Predicate.isTagged(input, 'OPTIONS')) {
    if (sources.collectionOptions === undefined) {
      return yield* unavailable();
    }
    const { chargeRef, proofs, target } = yield* sources
      .collectionOptions(input, configuration)
      .pipe(Effect.mapError((cause) => Object.defineProperty(unavailable(), 'cause', { value: cause })));
    const now = yield* recheck(context, configuration);
    const method = collectionMethod(context.scope, configuration, input, target, chargeRef, now);
    if (target.kind !== 'MERCHANT' || method === false) {
      return yield* unavailable();
    }
    const methods = merchantOptions(target, proofs, now, method);
    return { evidence: { resultCount: methods.length }, result: { _tag: 'OPTIONS' as const, methods } };
  }
  const { chargeRef, proof, selection } = yield* sources
    .collection(input, configuration)
    .pipe(Effect.mapError((cause) => Object.defineProperty(unavailable(), 'cause', { value: cause })));
  const now = yield* recheck(context, configuration);
  const method = collectionMethod(context.scope, configuration, input, selection, chargeRef, now);
  if (
    method === false ||
    input.variant !== selection.variant ||
    input.pickupCapabilityRef !== (selection.kind === 'MERCHANT' ? selection.pickupCapabilityRef : undefined)
  ) {
    return yield* unavailable();
  }
  const route = routeFor(configuration, method.method, selection, selection.country, 'COLLECTION', now);
  const result = verifyCollection(
    selection,
    {
      ...proof,
      validUntil: Math.min(proof.validUntil, route?.validUntil ?? proof.validUntil),
    },
    now,
    method,
  );
  return { evidence: { resultCount: 1 }, result };
});

export const readDeliveryCheckout = (input: CheckoutRequest, context: CheckoutContext) =>
  assessDeliveryCheckout(input, {
    readKey: context.readKey,
    scope: context.scope,
    services: { current: () => context.transaction(({ current }) => current()), sources: ownerEvidence(context) },
  });
