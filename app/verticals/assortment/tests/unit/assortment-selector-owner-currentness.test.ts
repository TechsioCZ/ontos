import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Fiber } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  assortmentSelectorOwnerRequirements,
  checkAssortmentSelectorOwnerCurrentness,
} from '../../src/adapters/assortment-selector-owner-currentness.ts';
import type { AssortmentSelectorTarget } from '../../src/services/assortment-currentness.ts';
import {
  categoryReadPath,
  delegationPath,
  productReadPath,
  relayingScope,
  selectorOwnerNetwork,
  staffAssertion,
} from '../support/selector-owner-network.ts';
import type { SelectorOwnerWorld } from '../support/selector-owner-network.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const productId = '40000000-0000-4000-8000-000000000001';
const categoryId = '60000000-0000-4000-8000-000000000001';
const staff = {
  authBindingId: '50000000-0000-4000-8000-000000000001',
  authContextRef: 'selector-owner-test',
  authMethod: 'session',
  correlationId: 'selector-owner-test',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId,
} as const satisfies OperationalScope;
const scope = relayingScope(staff);
const at = DateTime.makeUnsafe('2026-09-28T09:00:00.000Z');
const product: AssortmentSelectorTarget = { kind: 'PRODUCT', targetId: productId };
const category: AssortmentSelectorTarget = { kind: 'CATEGORY', targetId: categoryId };
const targets = [
  { path: productReadPath, request: { request: { operation: 'OBSERVE', productIds: [productId] } }, target: product },
  { path: categoryReadPath, request: { categoryId }, target: category },
] as const;
const crypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

const check = (
  world: Partial<SelectorOwnerWorld> = {},
  target: AssortmentSelectorTarget = product,
  asked: OperationalScope = scope,
) => {
  const network = selectorOwnerNetwork(() => ({ tenantId, ...world }));
  const verdict = network
    .over(checkAssortmentSelectorOwnerCurrentness(crypto, asked, at, target))
    .pipe(Effect.provide(FetchHttpClient.layer));
  return { network, verdict };
};

it.effect('asks Catalog about the exact record as the staff person, at Tenant scope', () =>
  Effect.gen(function* delegatedCatalogRead() {
    for (const { path, request, target } of targets) {
      const { network, verdict } = check({}, target);
      expect(yield* verdict).toBe('allowed');
      expect(network.calls.map((call) => call.path)).toEqual([delegationPath, path]);
      const [delegation, read] = network.calls;
      expect(delegation?.body).toMatchObject({
        audience: 'catalog',
        legalEntityScope: 'tenant',
        subject: { _tag: 'Assertion', sourceAssertion: staffAssertion },
      });
      expect(read?.authorization).toBe('Bearer destination-assertion');
      expect(read?.body).toMatchObject(request);
    }
  }),
);

it.effect('takes a Product as existing whether or not Catalog can classify it', () =>
  Effect.gen(function* existingProducts() {
    expect(yield* check({ unclassifiable: new Set([productId]) }).verdict).toBe('allowed');
  }),
);

it.effect('denies a record the Tenant does not have, or that the staff person may not ask about', () =>
  Effect.gen(function* refusedRecords() {
    for (const { target } of targets) {
      expect(yield* check({ absent: new Set([target.targetId]) }, target).verdict).toBe('denied');
      expect(yield* check({ catalog: 'FORBIDDEN' }, target).verdict).toBe('denied');
    }
  }),
);

it.effect('stays unavailable when an owner cannot answer or answers about something else', () =>
  Effect.gen(function* unansweredRecords() {
    const worlds: readonly Partial<SelectorOwnerWorld>[] = [
      { catalog: 'DOWN' },
      { delegation: 'REFUSES' },
      { answersFor: { id: '40000000-0000-4000-8000-000000000002' } },
      { answersFor: { tenantId: '10000000-0000-4000-8000-000000000002' } },
    ];
    for (const { target } of targets) {
      for (const world of worlds) {
        expect(yield* check(world, target).verdict).toBe('unavailable');
      }
    }
  }),
);

it.effect('gives up on a silent owner after the deadline, since the Action transaction is waiting', () =>
  Effect.gen(function* silentOwner() {
    for (const { target } of targets) {
      const running = yield* Effect.forkChild(check({ catalog: 'SILENT' }, target).verdict);
      yield* TestClock.adjust('3 seconds');
      expect(yield* Fiber.join(running)).toBe('unavailable');
    }
  }),
);

it.effect('makes no call without a verified assertion to relay or an identity Catalog can read', () =>
  Effect.gen(function* nothingToAsk() {
    for (const { network, verdict } of targets.flatMap(({ target }) => [
      check({}, target, staff),
      check({}, { ...target, targetId: 'not-an-identity' }),
    ])) {
      expect(yield* verdict).toBe('unavailable');
      expect(network.calls).toEqual([]);
    }
  }),
);

it('declares both Catalog questions of both Rule commands as relayed staff calls at Tenant scope', () => {
  expect(
    assortmentSelectorOwnerRequirements.map(({ callers, entrypointKey, provider }) => ({
      callers,
      entrypointKey,
      provider: provider.entrypointKey,
    })),
  ).toEqual(
    ['commerce.assortment.create-rule', 'commerce.assortment.create-rule-revision'].flatMap((entrypointKey) =>
      [
        'commerce.catalog.api.assortment-category-existence-v1',
        'commerce.catalog.api.assortment-product-classification-batch-v1',
      ].map((provider) => ({
        callers: [{ kind: 'person', legalEntityScope: 'tenant' }],
        entrypointKey,
        provider,
      })),
    ),
  );
});
