import { randomUUID } from 'node:crypto';
import { Effect, Redacted } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';
import { ConfigurationRecordIdSchema } from '../../packages/commerce-search-contracts/src/domain/configuration-identity.ts';
import { runDiscoveryLayering } from '../integration/support/commerce-search-discovery-layering.mts';

const probe = { matches: [], name: 'Zulu', productId: randomUUID() };
const survivor = { matches: [{ mechanism: 'SYNONYM' }], name: 'Alpha', productId: randomUUID() };
const guest = (host: string) => ({ bearer: Redacted.make(host), d24BaseUrl: `https://${host}` });
const activation = {
  activationId: ConfigurationRecordIdSchema.make(randomUUID()),
  generation: 1,
  revisionId: ConfigurationRecordIdSchema.make(randomUUID()),
};
const faults = ['stale listing', 'stale full', 'stale suggestions', 'wrong total', 'changed A'] as const;
const staleAt = new Map([
  [3, faults[0]],
  [2, faults[1]],
  [6, faults[2]],
]);
const exercise = (fault?: (typeof faults)[number]) => {
  let phase = 'initial';
  let withdrawn = false;
  const positions: [number, number] = [0, 0];
  const activate = (next: string) =>
    Effect.sync(() => {
      phase = next;
      return activation;
    });
  const client = HttpClient.make((request, url) => {
    const a = url.hostname === 'first.test';
    const shop = a ? 0 : 1;
    const index = positions[shop] % (a ? 9 : 7);
    positions[shop] += 1;
    const title = !a && phase === 'title';
    const active = phase === 'restored' && !withdrawn;
    const stale = active && (a ? fault === 'changed A' : fault !== undefined && fault === staleAt.get(index));
    const ordered = title || stale ? [survivor, probe] : [probe, survivor];
    const items = withdrawn ? [survivor] : ordered;
    const listing = index === 1 && !a ? [] : items;
    const body = () => {
      if (url.pathname.endsWith('/search-suggestions')) {
        return { groups: [{ group: 'PRODUCTS', items }], state: 'suggestions' };
      }
      if (url.pathname.endsWith('/searches')) {
        return { categories: { state: 'ready' }, content: { state: a ? 'disabled' : 'ready' }, products: { items } };
      }
      return {
        items: listing,
        nextCursor: randomUUID(),
        revisionId: a ? 'fixed' : phase,
        sort: title ? 'TITLE_ASC' : 'RELEVANCE',
        total: listing.length + Number(active && !a && fault === 'wrong total'),
      };
    };
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json(body(), { headers: { 'cache-control': 'no-store' } })),
    );
  });
  const titleOrder = activate('title');
  const run = runDiscoveryLayering(
    {
      first: guest('first.test'),
      probe: probe.productId,
      second: guest('second.test'),
      synonymProductId: survivor.productId,
      withdraw: Effect.sync(() => {
        withdrawn = true;
      }),
    },
    {
      activateSecond: activate('restored'),
      activateTenant: titleOrder,
      prepareSecond: titleOrder,
      rebuildFirst: (during, rollback) => Effect.andThen(during, rollback).pipe(Effect.as('rebuilt')),
      reseal: Effect.void,
      rollbackSecond: () => titleOrder,
    },
  ).pipe(Effect.provideService(HttpClient.HttpClient, client));
  return { run, withdrawn: () => withdrawn };
};

describe('activation while the first storefront rebuild waits', () => {
  it.effect('accepts fresh revisions and opaque cursors through withdrawal and rollback', () => exercise().run);
  for (const fault of faults) {
    it.effect(`rejects ${fault} before withdrawal can hide it`, () =>
      Effect.gen(function* check() {
        const scenario = exercise(fault);
        const error = yield* Effect.flip(scenario.run);
        expect(String(error)).toContain(
          fault === 'changed A' ? 'changed an A answer before withdrawal' : 'relevance order is not served',
        );
        expect(scenario.withdrawn()).toBe(false);
      }),
    );
  }
});
