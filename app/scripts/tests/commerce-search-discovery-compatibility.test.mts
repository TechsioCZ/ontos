import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryCompatibilityProof } from '../integration/support/commerce-search-discovery-compatibility.mts';
import {
  axis,
  broad,
  browse,
  group,
  red,
  runCompatibility,
} from './support/commerce-search-discovery-compatibility.spec.mts';
import { exerciseRefusal } from './support/commerce-search-discovery-configuration.spec.mts';
import { groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';

const token = 'offline-category-bearer';
const { catalog, limitProductIds } = groupFixture;
const projectionRevision = `${randomUUID()}:2:4:0`;
const fixture = Effect.gen(function* fixture() {
  const { configurationProof, groupsProof } = yield* exerciseRefusal(undefined, projectionRevision).run;
  return { axis, catalog, configurationProof, groupsProof, limitProductIds, projectionRevision };
});
const reject = (input: Parameters<typeof runCompatibility>[0], at: number, change: (reply: Reply) => Reply) =>
  Effect.gen(function* refusal() {
    const calls: number[] = [];
    const failure = yield* Effect.flip(
      runCompatibility(input, (index, reply) => {
        calls.push(index);
        return index === at ? change(reply) : reply;
      }),
    );
    expect(calls).toHaveLength(at + 1);
    return failure;
  });

describe('D24 variant compatibility across policy activation', () => {
  it.effect('binds both eight-question stages to the same catalog, projection, receipts and axis', () =>
    Effect.gen(function* binding() {
      const input = yield* fixture;
      const other = yield* fixture;
      const proof = yield* runCompatibility(input);
      expect(Reflect.ownKeys(proof)).toStrictEqual([]);
      expect(isDiscoveryCompatibilityProof(proof, input)).toBe(true);
      expect(isDiscoveryCompatibilityProof({ ...proof }, input)).toBe(false);
      for (const patch of [
        { catalog: { ...catalog } },
        { projectionRevision: `${projectionRevision}:1` },
        { groupsProof: other.groupsProof },
        { configurationProof: other.configurationProof },
        { limitProductIds: limitProductIds.toReversed() },
        ...Object.keys(axis).map((field) => ({ axis: { ...axis, [field]: randomUUID() } })),
      ]) {
        expect(isDiscoveryCompatibilityProof(proof, { ...input, ...patch })).toBe(false);
      }
    }),
  );
  it.effect('refuses copied or unrelated receipts before issuing evidence', () =>
    Effect.gen(function* receipts() {
      const input = yield* fixture;
      const other = yield* fixture;
      for (const patch of [
        { groupsProof: { ...input.groupsProof } },
        { configurationProof: other.configurationProof },
        { configurationProof: { ...input.configurationProof } },
      ]) {
        expect(yield* Effect.isFailure(runCompatibility({ ...input, ...patch }))).toBe(true);
      }
    }),
  );
  it.effect('refuses ambiguous owner identities before sending questions', () =>
    Effect.gen(function* identities() {
      const input = yield* fixture;
      for (const patch of [
        { blueId: axis.redId },
        { smallId: axis.largeId },
        { sizeAttributeId: axis.attributeId },
        { redVariantId: axis.blueVariantId },
        { productId: limitProductIds[0] },
      ]) {
        yield* Effect.flip(
          runCompatibility({ ...input, axis: { ...axis, ...patch } }, () => {
            throw new Error('Unexpected request');
          }),
        );
      }
    }),
  );
  it.effect('rejects invented browse evidence, wrong targets and cross-variant false positives', () =>
    Effect.gen(function* observations() {
      const input = yield* fixture;
      const wrongTarget = { ...red, exactTarget: { kind: 'variant', variantId: axis.blueVariantId } };
      const historical = [{ code: 'SKU', historical: true, kind: 'code' }];
      for (const [at, items] of [
        [0, [broad]],
        [8, [{ ...browse, exactTarget: red.exactTarget }]],
        [0, [{ ...browse, name: 'Kameninová sada modrá' }]],
        [8, [{ ...browse, productId: limitProductIds[1] }]],
        [1, [broad]],
        [9, [wrongTarget]],
        [1, [{ ...red, matches: historical }]],
        [2, [broad]],
        [2, [red]],
        [10, []],
        [10, [red]],
        [10, [wrongTarget]],
        [10, [browse]],
        [10, [{ ...broad, matches: historical }]],
        [10, [broad, broad]],
        [9, [red, wrongTarget]],
      ] as const) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, items, total: items.length } }));
      }
      for (const at of Array.from({ length: 16 }, (_, index) => index)) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, total: 2 } }));
      }
    }),
  );
  it.effect('requires positive prospective counts even when no single variant satisfies red and large', () =>
    Effect.gen(function* prospective() {
      const input = yield* fixture;
      const blue = group(axis.attributeId, axis.blueId);
      const small = group(axis.sizeAttributeId, axis.smallId);
      for (const at of [6, 14]) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, items: [browse], total: 1 } }));
        yield* reject(input, at, (reply) => ({
          ...reply,
          body: { items: [], sort: 'RELEVANCE', state: 'results', total: 0 },
        }));
        for (const field of ['sort', 'state', 'variantId']) {
          yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, [field]: axis.blueVariantId } }));
        }
        yield* reject(input, at, (reply) => ({
          ...reply,
          body: { ...reply.body, facets: { items: [blue, small], state: 'disabled' } },
        }));
        for (const items of [
          [],
          [blue],
          [small],
          [blue, blue, small],
          [blue, small, group(randomUUID(), randomUUID())],
          [group(axis.attributeId, axis.blueId, axis.blueId), small],
          [blue, group(axis.sizeAttributeId, axis.smallId, axis.largeId)],
          [group(axis.attributeId, axis.redId), small],
          [blue, group(axis.sizeAttributeId, axis.largeId)],
          [blue, { ...small, values: small.values.map(({ value }) => ({ value })) }],
          ...[0, 2].map((count) => [{ ...blue, values: blue.values.map((bucket) => ({ ...bucket, count })) }, small]),
          [blue, { ...small, variantId: axis.redVariantId }],
          [blue, { ...small, values: small.values.map((bucket) => ({ ...bucket, productId: catalog.hidden })) }],
        ]) {
          yield* reject(input, at, (reply) => ({
            ...reply,
            body: { ...reply.body, facets: { items, state: 'ready' } },
          }));
        }
      }
    }),
  );
  it.effect('accepts reordered groups and buckets but not extra identities or match evidence', () =>
    Effect.gen(function* permutations() {
      const input = yield* fixture;
      yield* runCompatibility(input, (index, reply) =>
        index % 8 === 3
          ? {
              ...reply,
              body: {
                ...reply.body,
                facets: {
                  items: [
                    group(axis.sizeAttributeId, axis.largeId, axis.smallId),
                    group(axis.attributeId, axis.blueId, axis.redId),
                  ],
                  state: 'ready',
                },
              },
            }
          : reply,
      );
      for (const at of [3, 4, 5, 7, 11, 12, 13, 15]) {
        for (const item of [
          broad,
          { ...browse, exactTarget: red.exactTarget },
          { ...browse, variantId: axis.blueVariantId },
        ]) {
          yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, items: [item] } }));
        }
      }
    }),
  );
  it.effect('refuses unsafe edge headers and redacts failure details in both stages', () =>
    Effect.gen(function* boundaries() {
      const input = yield* fixture;
      for (const [name, value] of [
        ['cache-control', 'public'],
        ['set-cookie', 'session=unexpected'],
        ['x-correlation-id', 'not-a-uuid'],
        ['x-debug', catalog.hidden],
        ['x-debug', catalog.hiddenVariant],
        ['x-debug', token],
      ] as const) {
        yield* reject(input, 9, (reply) => {
          reply.headers.set(name, value);
          return reply;
        });
      }
      const repeated = randomUUID();
      yield* Effect.flip(
        runCompatibility(input, (index, reply) => {
          if (index === 0 || index === 8) {
            reply.headers.set('x-correlation-id', repeated);
          }
          return reply;
        }),
      );
      for (const at of [2, 10]) {
        const issue = yield* reject(input, at, (reply) => ({
          ...reply,
          body: { detail: catalog.hidden, token },
          status: 503,
        }));
        expect(issue.message).toContain(at === 2 ? 'strict' : 'broad');
        expect(issue.message).not.toContain(catalog.hidden);
        expect(issue.message).not.toContain(token);
        expect(issue.message).not.toContain(axis.blueId);
      }
    }),
  );
});
