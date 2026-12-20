import { ConfigProvider, Effect, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';
import { channelRouteKeys, channelRouteOwnerAttempts } from '@app/commerce-storefront-api-contracts/deployment';
import { demoMarketEnvironment, withoutDemoMarketSettings } from './demo-market-environment.mts';

const customer = 'commerce-customer-context';
const storefront = 'commerce-storefront-api';
const worker = 'outbox-worker-host';
const limits = Object.fromEntries(
  channelRouteKeys.map((route) => [
    route,
    {
      deadlineMillis: 1000,
      maxBodyBytes: 1024,
      maxOwnerAttempts: channelRouteOwnerAttempts(route),
    },
  ]),
);
const context = { ONTOS_PURCHASING_CONTEXT_KEY: Buffer.alloc(32, 1).toString('base64') };
const edge = {
  ONTOS_STOREFRONT_CURSOR_KEY: Buffer.alloc(32, 2).toString('base64'),
  ONTOS_STOREFRONT_ROUTE_LIMITS: JSON.stringify(limits),
};
const resolve = (modules: string[], owners: string[], values: Record<string, string>) =>
  demoMarketEnvironment(modules, owners).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(values))));

it.effect('scopes MAIN market settings to released services and the hosted customer worker only', () =>
  Effect.gen(function* mapping() {
    const env = yield* resolve([customer, storefront, 'pricing'], [customer, 'pricing'], { ...context, ...edge });
    const plain = Object.fromEntries(
      Array.from(env, ([id, settings]) => [
        id,
        Object.fromEntries(Object.entries(settings).map(([name, value]) => [name, Redacted.value(value)])),
      ]),
    );
    expect(plain).toEqual({ [customer]: context, [storefront]: edge, [worker]: context });
    expect(Object.keys(withoutDemoMarketSettings).toSorted()).toStrictEqual([
      'ONTOS_PURCHASING_CONTEXT_KEY',
      'ONTOS_STOREFRONT_CURSOR_KEY',
      'ONTOS_STOREFRONT_ROUTE_LIMITS',
    ]);
    for (const value of Object.values(withoutDemoMarketSettings)) {
      expect(value).toBeUndefined();
    }
    expect([...(yield* resolve([customer], ['pricing'], context)).keys()]).toEqual([customer]);
    expect([...(yield* resolve([storefront], [storefront], edge)).keys()]).toEqual([storefront]);
    expect((yield* resolve(['commerce-market-catalog'], [], {})).size).toBe(0);
  }),
);

it.effect('rejects missing or malformed keys and incomplete or underfunded route limits without echoing inputs', () =>
  Effect.gen(function* invalid() {
    const reused = yield* resolve([customer, storefront], [], {
      ...context,
      ...edge,
      ONTOS_STOREFRONT_CURSOR_KEY: context.ONTOS_PURCHASING_CONTEXT_KEY,
    }).pipe(Effect.flip);
    expect(String(reused)).toContain('ONTOS_STOREFRONT_CURSOR_KEY');
    expect(String(reused)).not.toContain(context.ONTOS_PURCHASING_CONTEXT_KEY);
    for (const [moduleId, variable, values] of [
      [customer, 'ONTOS_PURCHASING_CONTEXT_KEY', {}],
      [customer, 'ONTOS_PURCHASING_CONTEXT_KEY', { ONTOS_PURCHASING_CONTEXT_KEY: 'unresolved-secret' }],
      [storefront, 'ONTOS_STOREFRONT_CURSOR_KEY', {}],
      [storefront, 'ONTOS_STOREFRONT_CURSOR_KEY', { ...edge, ONTOS_STOREFRONT_CURSOR_KEY: 'AAAA' }],
      [storefront, 'ONTOS_STOREFRONT_ROUTE_LIMITS', { ONTOS_STOREFRONT_CURSOR_KEY: edge.ONTOS_STOREFRONT_CURSOR_KEY }],
      [storefront, 'ONTOS_STOREFRONT_ROUTE_LIMITS', { ...edge, ONTOS_STOREFRONT_ROUTE_LIMITS: '{}' }],
      [
        storefront,
        'ONTOS_STOREFRONT_ROUTE_LIMITS',
        {
          ...edge,
          ONTOS_STOREFRONT_ROUTE_LIMITS: JSON.stringify({
            ...limits,
            'markets.list': { ...limits['markets.list'], maxOwnerAttempts: 1 },
          }),
        },
      ],
    ] as const) {
      const failure = yield* resolve([moduleId], [], values).pipe(Effect.flip);
      expect(String(failure)).toContain(variable);
      expect(String(failure)).not.toContain('unresolved-secret');
    }
  }),
);
