import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryLexicalProof } from '../integration/support/commerce-search-discovery-lexical.mts';
import { exerciseRefusal } from './support/commerce-search-discovery-configuration.spec.mts';
import { groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import { runLexical, runRecoveredLexical } from './support/commerce-search-discovery-lexical.spec.mts';
import { exactSku, title } from './support/commerce-search-discovery-retail.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';

const token = 'offline-category-bearer';
const { catalog, limitProductIds } = groupFixture;
const projectionRevision = `${randomUUID()}:2:4:0`;
const fixture = Effect.gen(function* fixture() {
  const { configurationProof, groupsProof, productsOnlyProof } = yield* exerciseRefusal(undefined, projectionRevision)
    .run;
  return {
    catalog,
    configurationProof,
    englishProjectionRevision: `${randomUUID()}:2:4:0`,
    groupsProof,
    limitProductIds,
    productsOnlyProof,
    projectionRevision,
  };
});
const reject = (input: Parameters<typeof runLexical>[0], at: number, change: (reply: Reply) => Reply) =>
  Effect.gen(function* refusal() {
    const calls: number[] = [];
    const failure = yield* Effect.flip(
      runLexical(input, (index, reply) => {
        calls.push(index);
        return index === at ? change(reply) : reply;
      }),
    );
    expect(calls).toHaveLength(at + 1);
    return failure;
  });

describe('D24 lexical discovery across policy activation', () => {
  it.effect('binds evidence to both publications and the original receipts', () =>
    Effect.gen(function* binding() {
      const input = yield* fixture;
      const other = yield* fixture;
      const proof = yield* runLexical(input);
      expect(Reflect.ownKeys(proof)).toStrictEqual([]);
      expect(isDiscoveryLexicalProof(proof, input)).toBe(true);
      expect(isDiscoveryLexicalProof({ ...proof }, input)).toBe(false);
      for (const patch of [
        { catalog: { ...catalog } },
        { projectionRevision: other.englishProjectionRevision },
        { englishProjectionRevision: other.englishProjectionRevision },
        { limitProductIds: limitProductIds.toReversed() },
        { groupsProof: other.groupsProof },
        { configurationProof: other.configurationProof },
        { productsOnlyProof: other.productsOnlyProof },
      ]) {
        expect(isDiscoveryLexicalProof(proof, { ...input, ...patch })).toBe(false);
      }
      for (const patch of [
        { groupsProof: { ...input.groupsProof } },
        { configurationProof: other.configurationProof },
        { productsOnlyProof: { ...input.productsOnlyProof } },
      ]) {
        expect(yield* Effect.isFailure(runLexical({ ...input, ...patch }))).toBe(true);
      }
    }),
  );
  it.effect('rejects premature synonyms, partial matches, cross-language hits and incorrect attribution', () =>
    Effect.gen(function* matches() {
      const input = yield* fixture;
      const direct = { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' };
      const description = { ...direct, field: 'PRODUCT_DESCRIPTION' };
      const hit = {
        link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
        matches: [direct],
        name: 'Kameninová sada zelená - držák',
        productId: limitProductIds[3],
      };
      const english = { ...hit, name: 'Stoneware set yellow - phone', productId: limitProductIds[4] };
      const morphology = { ...description, mechanism: 'MORPHOLOGY' };
      for (const [question, items] of [
        [0, [hit]],
        [1, [{ ...english, matches: [{ ...direct, mechanism: 'SYNONYM' }] }]],
        [2, []],
        [3, [{ ...hit, matches: [direct, description] }]],
        [4, [{ ...hit, matches: [description] }]],
        [5, [{ ...hit, matches: [morphology, morphology] }]],
        [6, [hit]],
        [7, [hit]],
        [8, [hit]],
        [15, [english]],
        [17, [english]],
        [18, [hit]],
        [19, [english]],
        [22, [hit]],
      ] as const) {
        yield* reject(input, question * 3, (reply) => ({
          ...reply,
          body: { ...reply.body, items: [...items], total: items.length },
        }));
      }
      yield* reject(input, 7, (reply) => ({ ...reply, body: { ...reply.body, products: { items: [hit], total: 2 } } }));
      yield* reject(input, 8, (reply) => ({
        ...reply,
        body: { ...reply.body, groups: [{ group: 'PRODUCTS', items: [] }] },
      }));
    }),
  );
  it.effect('stops at unsafe responses and keeps private data out of errors', () =>
    Effect.gen(function* privacy() {
      const input = yield* fixture;
      for (const [name, value] of [
        ['cache-control', 'public'],
        ['set-cookie', 'session=unexpected'],
        ['x-debug', catalog.hiddenVariant],
        ['x-debug', token],
      ] as const) {
        yield* reject(input, 6, (reply) => {
          reply.headers.set(name, value);
          return reply;
        });
      }
      for (const at of [1, 8]) {
        const issue = yield* reject(input, at, (reply) => ({
          ...reply,
          body: { detail: catalog.hidden, token },
          status: 503,
        }));
        expect(issue.message).not.toContain(catalog.hidden);
        expect(issue.message).not.toContain(token);
      }
    }),
  );
});

const recovered = {
  catalog,
  limitProductIds,
  recoveredEnglishRevision: `${randomUUID()}:2:4:0`,
  recoveredRevision: `${randomUUID()}:2:4:0`,
};
const rejectRecovered = (at: number, change: (reply: Reply) => Reply) =>
  Effect.gen(function* refusal() {
    let calls = 0;
    const issue = yield* Effect.flip(
      runRecoveredLexical(recovered, (index, reply) => {
        calls += 1;
        return index === at ? change(reply) : reply;
      }),
    );
    expect(calls).toBe(at + 1);
    return issue;
  });

describe('D24 lexical discovery after recovery', () => {
  it.effect('checks both languages and all three products-only routes', () =>
    Effect.asVoid(runRecoveredLexical(recovered)),
  );
  it.effect('rejects a resurrected mug by title or SKU in either language', () =>
    Effect.gen(function* resurrection() {
      const english = { ...title, name: 'Highland mug - visible' };
      for (const [at, hit] of [
        [0, title],
        [3, english],
        [6, exactSku],
        [9, { ...exactSku, name: english.name }],
      ] as const) {
        yield* rejectRecovered(at, (reply) => ({ ...reply, body: { ...reply.body, items: [hit], total: 1 } }));
      }
    }),
  );
  it.effect('rejects lost positives, stale attribution and re-enabled groups', () =>
    Effect.gen(function* policy() {
      for (const at of [12, 15, 18]) {
        yield* rejectRecovered(at, (reply) => ({ ...reply, body: { ...reply.body, items: [], total: 0 } }));
      }
      const direct = { ...title, name: 'Stoneware set yellow - phone', productId: limitProductIds[4] };
      yield* rejectRecovered(20, (reply) => ({
        ...reply,
        body: { ...reply.body, groups: [{ group: 'PRODUCTS', items: [direct] }] },
      }));
      yield* rejectRecovered(1, (reply) => ({
        ...reply,
        body: { ...reply.body, categories: { items: [], state: 'ready' } },
      }));
      yield* rejectRecovered(2, (reply) => ({
        ...reply,
        body: {
          ...reply.body,
          groups: [
            { group: 'PRODUCTS', items: [] },
            { group: 'CONTENT', items: [] },
          ],
        },
      }));
    }),
  );
  it.effect('rejects leaked identifiers without echoing them', () =>
    Effect.gen(function* privacy() {
      for (const value of [catalog.hiddenVariant, catalog.permitted, token]) {
        const issue = yield* rejectRecovered(19, (reply) => {
          reply.headers.set('x-debug', value);
          return reply;
        });
        expect(issue.message).not.toContain(value);
      }
    }),
  );
});
