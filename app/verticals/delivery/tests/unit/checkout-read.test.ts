import { Effect, Predicate, Schema } from 'effect';
import { DeliveryConfigurationUnavailable } from '../../shared/domain/configuration-unavailable.ts';
import { TestClock } from 'effect/testing';
import { it, expect } from 'effect-rstest';
import { DeliveryCheckoutResponseSchema } from '../../shared/apis/delivery-checkout.ts';
import { assessDeliveryCheckout, readPickupDirectory } from '../../src/api/delivery-services.ts';
import { DeliveryEvidenceUnavailable } from '../../src/domain/delivery-evidence.ts';
import { binding, home, scope, simulatedOwners } from '../support/checkout.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);

it.effect('isolates late service changes and failures in discovery and blocks the exact stale choice', () =>
  Effect.gen(function* decisionRace() {
    yield* TestClock.setTime(10);
    const sources = simulatedOwners();
    const extra = home(7000, 'second');
    const config = {
      methods: [...home().methods, ...extra.methods],
      providers: [...home().providers, ...extra.providers],
    };
    const { result: initial } = yield* assessDeliveryCheckout(request, context);
    if (!Predicate.isTagged(initial, 'DISCOVERY') || initial.offers[0] === undefined) {
      yield* Effect.die(initial);
      return;
    }
    const [selection] = initial.offers;
    for (const status of ['UNAVAILABLE', 'STALE'] as const) {
      let calls = 0;
      const changing = {
        ...sources,
        service: (input: Parameters<typeof sources.service>[0]) => {
          if (input.configuration.method.methodRef !== 'home') {
            return sources.service(input);
          }
          calls += 1;
          if (calls === 1) {
            return sources.service(input);
          }
          return status === 'UNAVAILABLE'
            ? Effect.fail(new DeliveryEvidenceUnavailable({ reason: status }))
            : sources
                .service(input)
                .pipe(Effect.map((facts) => ({ ...facts, service: { ...facts.service, revision: '2' } })));
        },
      };
      const read = { ...context, services: { current: () => Effect.succeed(config), sources: changing } };
      const { result } = yield* assessDeliveryCheckout(request, read);
      expect(yield* Schema.encodeEffect(DeliveryCheckoutResponseSchema)(result)).toMatchObject({
        complete: false,
        issues: [{ methodRef: 'home', reason: 'SERVICE', status }],
        offers: [{ methodRef: 'second' }],
      });
      calls = 0;
      const exact = yield* assessDeliveryCheckout({ ...request, _tag: 'SELECT', selection }, read);
      expect(Predicate.isTagged(exact.result, 'BLOCKED') && exact.result.reason).toBe(status);
    }
  }).pipe(withStandInDatabaseClock),
);
