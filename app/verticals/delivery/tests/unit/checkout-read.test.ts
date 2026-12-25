import { Effect, Predicate, Schema } from 'effect';
import { DeliveryConfigurationUnavailable } from '../../shared/domain/configuration-unavailable.ts';
import { TestClock } from 'effect/testing';
import { it, expect } from 'effect-rstest';
import { DeliveryCheckoutResponseSchema } from '../../shared/apis/delivery-checkout.ts';
import { assessDeliveryCheckout, readPickupDirectory } from '../../src/api/delivery-services.ts';
import { binding, home, scope, simulatedOwners } from '../support/checkout.ts';

const request = { ...binding, _tag: 'DISCOVER' } as const;
const context = {
  readKey: 'commerce.delivery.api.delivery-checkout',
  scope: {
    ...scope,
    authBindingId: scope.principalId,
    authContextRef: 'session',
    authMethod: 'session' as const,
    correlationId: 'invocation',
  },
  services: { current: () => Effect.succeed(home()), sources: simulatedOwners() },
};
it.effect('serves the public checkout contract only through scoped owner evidence', () =>
  Effect.gen(function* governedRead() {
    yield* TestClock.setTime(10);
    const { result } = yield* assessDeliveryCheckout(request, context);
    const encoded = yield* Schema.encodeEffect(DeliveryCheckoutResponseSchema)(result);
    expect(encoded).toMatchObject({ complete: true, offers: [{ displayMinor: 9900 }] });
    expect(
      yield* Effect.flip(
        assessDeliveryCheckout(request, {
          ...context,
          services: {
            ...context.services,
            current: () =>
              Effect.fail(
                new DeliveryConfigurationUnavailable({ code: 'delivery_configuration_unavailable', reason: 'storage' }),
              ),
          },
        }),
      ),
    ).toMatchObject({ code: 'read_handler_unavailable' });
    expect(
      yield* Effect.flip(readPickupDirectory({ area: 'city', methodRef: 'home', storefrontRef: 'other' }, context)),
    ).toMatchObject({ code: 'read_handler_unavailable' });
  }),
);
it.effect('rejects configuration races and expires offers while an owner lookup is pending', () =>
  Effect.gen(function* currentRead() {
    yield* TestClock.setTime(10);
    const sources = simulatedOwners();
    const delayed = {
      ...sources,
      service: (input: Parameters<typeof sources.service>[0]) =>
        TestClock.setTime(100).pipe(Effect.andThen(sources.service(input))),
    };
    const answer = yield* assessDeliveryCheckout(request, {
      ...context,
      services: { ...context.services, sources: delayed },
    });
    expect(answer.result).toMatchObject({ complete: false, issues: [{ status: 'STALE' }], offers: [] });
    yield* TestClock.setTime(10);
    let price = 9900;
    const racing = {
      ...context.services,
      current: () => {
        price += 1;
        return Effect.succeed(home(price));
      },
    };
    expect(yield* Effect.flip(assessDeliveryCheckout(request, { ...context, services: racing }))).toMatchObject({
      code: 'read_handler_unavailable',
    });
  }),
);

it.effect('discards an offer when the exact Cart changes during the lookup', () =>
  Effect.gen(function* cartRace() {
    yield* TestClock.setTime(10);
    const sources = simulatedOwners();
    const before = yield* sources.checkout(request);
    let { purchase } = before;
    const changing = {
      ...sources,
      checkout: () => Effect.succeed({ ...before, purchase }),
      service: (input: Parameters<typeof sources.service>[0]) => {
        purchase = { ...purchase, cartRevision: '2' };
        return sources.service(input);
      },
    };
    const answer = yield* assessDeliveryCheckout(request, {
      ...context,
      services: { ...context.services, sources: changing },
    });
    expect(Predicate.isTagged(answer.result, 'BLOCKED') && answer.result.reason).toBe('STALE');
  }),
);

it.effect('discards an offer superseded by a new service decision while the owner evidence is rechecked', () =>
  Effect.gen(function* decisionRace() {
    yield* TestClock.setTime(10);
    const sources = simulatedOwners();
    let revision = 0;
    const changing = {
      ...sources,
      service: (input: Parameters<typeof sources.service>[0]) =>
        sources.service(input).pipe(
          Effect.map((facts) => {
            revision += 1;
            return { ...facts, service: { ...facts.service, revision: String(revision) } };
          }),
        ),
    };
    const { result } = yield* assessDeliveryCheckout(request, {
      ...context,
      services: { ...context.services, sources: changing },
    });
    expect(Predicate.isTagged(result, 'BLOCKED') && result.reason).toBe('STALE');
  }),
);
