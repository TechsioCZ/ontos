import { createHash } from 'node:crypto';

import {
  OpenSelectionPopulationEntrySchema,
  OpenSelectionPopulationResponseSchema,
} from '@app/commerce-cart-contracts/open-selection-population';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { verifyCartPopulation } from '../../api/cart-open-selection-population.ts';

/*
 * E29 #1929: Catalog verifies the complete, canonical material of Cart's v1 population of signed-in customer
 * (Principal) Carts, a Guest-held entry refused at the contract, and the declared limits included. The Cart owner's own boundary run is the
 * PostgreSQL suite in `commerce-cart`; this one proves Catalog's side of the same material.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-000000000001';
const MAX_BYTES = 2_097_152;
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const id = (prefix: number, index: number) =>
  `${prefix.toString(16).padStart(8, '0')}-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
const plainSelection = (index: number) => ({
  productRef: ref('commerce.catalog.product', id(1, 1)),
  variantRef: ref('commerce.catalog.variant', id(2, index)),
});
const selection = (index: number, choices: readonly { choiceKey: string; value: string }[] = []) =>
  choices.length === 0
    ? plainSelection(index)
    : {
        ...plainSelection(index),
        configuration: {
          choices,
          definition: { resourceRef: ref('commerce.catalog.configuration-definition', id(7, 1)), revision: 1 },
          productRef: ref('commerce.catalog.product', id(1, 1)),
          variantRef: ref('commerce.catalog.variant', id(2, index)),
        },
      };
const choice = (n: number, length: number) => ({
  choiceKey: `choice-${n.toString().padStart(3, '0')}`,
  value: 'x'.repeat(length),
});
const cartRef = (index: number) => ({
  moduleId: 'commerce.cart',
  resourceId: id(3, index),
  resourceType: 'commerce.cart.cart',
  tenantId,
});
const entryBase = (index: number, chosen: readonly { choiceKey: string; value: string }[]) => ({
  cartRef: cartRef(index),
  cartRevisionRef: { resourceRef: cartRef(index), revision: 1, revisionId: id(4, index) },
  legalEntityId,
  originRevisionId: id(4, index),
  position: 0,
  selection: selection(index, chosen),
  selectionId: id(5, index),
  sourceActionInvocationId: id(6, index),
});
const principalEntry = (index: number, chosen: readonly { choiceKey: string; value: string }[] = []) => ({
  ...entryBase(index, chosen),
  createdByPrincipalId: principalId,
  preparationPrincipalId: principalId,
});
const decodeEntry = Schema.decodeUnknownSync(OpenSelectionPopulationEntrySchema);
const materialOf = (entries: readonly (typeof OpenSelectionPopulationEntrySchema.Type)[]) =>
  Schema.encodeSync(OpenSelectionPopulationEntrySchema.pipe(Schema.Array, Schema.fromJsonString))(entries);
const populationOf = (entries: readonly (typeof OpenSelectionPopulationEntrySchema.Type)[]) => {
  const digest = createHash('sha256').update(materialOf(entries)).digest('hex');
  return Schema.decodeUnknownSync(Schema.toType(OpenSelectionPopulationResponseSchema))({
    complete: true,
    digest,
    entries,
    generation: '1',
    observedAt: DateTime.makeUnsafe('2026-12-01T12:00:00.000Z'),
    owner: 'commerce.cart',
    protocol: 'CART_OPEN_SELECTION_POPULATION.v1',
    revisionToken: `cart:v1:${tenantId}:1:${digest}`,
    scope: 'TENANT_ALL_DURABLE_OPEN_PRINCIPAL_CART_SELECTIONS',
    selectionCount: entries.length,
    tenantId,
  });
};
const bytesOf = (entries: readonly (typeof OpenSelectionPopulationEntrySchema.Type)[]) =>
  new TextEncoder().encode(materialOf(entries)).length;

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('verifies a population of Principal-held entries and releases every selection', () =>
    Effect.gen(function* principalPopulation() {
      const entries = [decodeEntry(principalEntry(1)), decodeEntry(principalEntry(2))];
      const evidence = yield* verifyCartPopulation(populationOf(entries), tenantId);
      expect(evidence.selections).toHaveLength(2);
      expect(evidence.complete).toBe(true);
    }),
  );
});

it('refuses a Guest-held entry and a Principal entry without its Principal identities', () => {
  const guest = { ...entryBase(1, []), guestHolder: { guestSessionRef: 'guest-session-1' } };
  expect(() => decodeEntry(guest)).toThrow();
  expect(() =>
    Schema.decodeUnknownSync(OpenSelectionPopulationEntrySchema, { onExcessProperty: 'error' })({
      ...principalEntry(1),
      guestHolder: { guestSessionRef: 'guest-session-1' },
    }),
  ).toThrow();
  const { preparationPrincipalId: _principal, ...withoutPreparation } = principalEntry(1);
  expect(() => decodeEntry(withoutPreparation)).toThrow();
  const { createdByPrincipalId: _creator, ...withoutCreator } = principalEntry(1);
  expect(() => decodeEntry(withoutCreator)).toThrow();
});

it('accepts exactly 1,000 entries and refuses 1,001 at the contract', () => {
  const thousand = Array.from({ length: 1000 }, (_, index) => decodeEntry(principalEntry(index + 1)));
  expect(populationOf(thousand).selectionCount).toBe(1000);
  const extra = [...thousand, decodeEntry(principalEntry(1001))];
  expect(() => populationOf(extra)).toThrow();
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('verifies material of exactly 2 MiB and refuses one byte more, with far fewer than 1,000 entries', () =>
    Effect.gen(function* materialLimit() {
      const full = Array.from({ length: 20 }, (_, index) => choice(index, 300));
      const bulk = (index: number) => decodeEntry(principalEntry(index, full));
      const perEntry = bytesOf([bulk(1)]) - 2;
      const entries = Array.from({ length: Math.floor((MAX_BYTES - 12_000) / (perEntry + 1)) }, (_, index) =>
        bulk(index + 1),
      );
      // Tune one further entry so the canonical material is exactly the declared limit.
      const tuned = (count: number, last: number) => [
        ...Array.from({ length: count }, (_, index) => choice(index, 250)),
        choice(count, last),
      ];
      const withProbe = [...entries, decodeEntry(principalEntry(900, tuned(0, 1)))];
      const gap = MAX_BYTES - bytesOf(withProbe);
      expect(gap).toBeGreaterThan(0);
      const cost = JSON.stringify(choice(0, 250)).length + 1;
      const count = Math.floor(gap / cost);
      const exact = [...entries, decodeEntry(principalEntry(900, tuned(count, 1 + (gap - count * cost))))];
      expect(bytesOf(exact)).toBe(MAX_BYTES);
      expect(exact.length).toBeLessThan(1000);
      expect((yield* verifyCartPopulation(populationOf(exact), tenantId)).selections).toHaveLength(exact.length);
      const over = [...entries, decodeEntry(principalEntry(900, tuned(count, 2 + (gap - count * cost))))];
      expect(bytesOf(over)).toBe(MAX_BYTES + 1);
      const refused = yield* Effect.flip(verifyCartPopulation(populationOf(over), tenantId));
      expect(refused).toMatchObject({
        code: 'cart_open_selection_population_unavailable',
        reason: 'The Cart population exceeds its declared V1 material limit',
      });
    }),
  );

  suite.effect('refuses a population whose token or digest does not bind its complete material', () =>
    Effect.gen(function* alteredMaterial() {
      const entries = [decodeEntry(principalEntry(1)), decodeEntry(principalEntry(2))];
      const population = populationOf(entries);
      const narrowed = { ...population, entries: population.entries.slice(1), selectionCount: 1 };
      const refused = yield* Effect.flip(verifyCartPopulation(narrowed, tenantId));
      expect(refused.reason).toBe('The Cart population token does not bind its complete owner material');
    }),
  );
});
