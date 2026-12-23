import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryCompatibilityProof } from '../integration/support/commerce-search-discovery-compatibility.mts';
import {
  axis,
  bounds,
  terms,
  broad,
  browse,
  group,
  red,
  runCompatibility,
} from './support/commerce-search-discovery-compatibility.spec.mts';
import { exerciseRefusal } from './support/commerce-search-discovery-configuration.spec.mts';
import { groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';
import { discoveryOfferedSorts } from '../integration/support/commerce-search-discovery-expected.mts';

const correlationHeader = 'x-correlation-id';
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
  it.effect('binds both thirteen-question stages to the same catalog, projection, receipts and axis', () =>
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
        { capacityAttributeId: axis.attributeId },
        { unitId: axis.capacityAttributeId },
        { foreignUnitId: axis.unitId },
        { foreignUnitId: 'g' },
        { unitId: 'ml' },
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
        [13, [{ ...browse, exactTarget: red.exactTarget }]],
        [0, [{ ...browse, name: 'Kameninová sada modrá' }]],
        [13, [{ ...browse, productId: limitProductIds[1] }]],
        [1, [broad]],
        [14, [wrongTarget]],
        [1, [{ ...red, matches: historical }]],
        [2, [broad]],
        [2, [red]],
        [15, []],
        [15, [red]],
        [15, [wrongTarget]],
        [15, [browse]],
        [15, [{ ...broad, matches: historical }]],
        [15, [broad, broad]],
        [14, [red, wrongTarget]],
      ] as const) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, items, total: items.length } }));
      }
      for (const at of Array.from({ length: 26 }, (_, index) => index)) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, total: 2 } }));
      }
    }),
  );
  it.effect('requires positive prospective counts even when no single variant satisfies red and large', () =>
    Effect.gen(function* prospective() {
      const input = yield* fixture;
      const blue = group(axis.attributeId, axis.blueId);
      const small = group(axis.sizeAttributeId, axis.smallId);
      for (const at of [6, 19]) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, items: [browse], total: 1 } }));
        yield* reject(input, at, (reply) => ({
          ...reply,
          body: { items: [], sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results', total: 0 },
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
        index % 13 === 3
          ? {
              ...reply,
              body: {
                ...reply.body,
                facets: {
                  items: [
                    bounds('250', '350'),
                    terms('350', '250'),
                    group(axis.sizeAttributeId, axis.largeId, axis.smallId),
                    group(axis.attributeId, axis.blueId, axis.redId),
                  ],
                  state: 'ready',
                },
              },
            }
          : reply,
      );
      for (const at of [3, 4, 5, 7, 8, 10, 16, 17, 18, 20, 21, 23]) {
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
  it.effect('distinguishes prospective measurement terms from the self-excluding range', () =>
    Effect.gen(function* capacity() {
      const input = yield* fixture;
      const blue = group(axis.attributeId, axis.blueId);
      const large = group(axis.sizeAttributeId, axis.largeId);
      const full = bounds('250', '350');
      const term = terms('350');
      for (const offset of [0, 13]) {
        for (const [probe, groups] of [
          [8, [blue, large, term]],
          [8, [blue, large, full]],
          [8, [blue, large, term, full, full]],
          [8, [blue, large, term, bounds('350', '350')]],
          [8, [blue, large, term, { ...full, unitId: axis.foreignUnitId }]],
          [8, [blue, large, terms('250', '350'), full]],
          [
            8,
            [
              blue,
              large,
              {
                ...term,
                values: term.values.map(({ value }) => ({ count: 1, value: { ...value, unitId: axis.foreignUnitId } })),
              },
              full,
            ],
          ],
          [8, [blue, large, { ...term, values: term.values.map(({ value }) => ({ count: 2, value })) }, full]],
          [9, [blue, full]],
          [9, [blue, bounds('250', '250'), term]],
          [
            10,
            [
              group(axis.attributeId, axis.redId),
              group(axis.sizeAttributeId, axis.smallId),
              terms('250'),
              bounds('250', '250'),
            ],
          ],
          [11, []],
          [11, [full, term]],
          [11, [{ ...full, productId: catalog.hidden }]],
        ] as const) {
          yield* reject(input, offset + probe, (reply) => ({
            ...reply,
            body: { ...reply.body, facets: { items: groups, state: 'ready' } },
          }));
        }
      }
    }),
  );
  it.effect('requires a correlated retryable foreign-unit problem without private evidence', () =>
    Effect.gen(function* unavailable() {
      const input = yield* fixture;
      for (const at of [12, 25]) {
        for (const patch of [
          { retryable: false },
          { code: 'INVALID_REQUEST' },
          { correlationId: randomUUID() },
          { detail: catalog.hidden },
          { unitId: axis.foreignUnitId },
        ]) {
          const issue = yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, ...patch } }));
          expect(issue.message).not.toContain(catalog.hidden);
          expect(issue.message).not.toContain(axis.foreignUnitId);
        }
        yield* reject(input, at, (reply) => ({ ...reply, status: 200 }));
        for (const [name, value] of [
          ['content-type', 'application/json'],
          ['x-debug', token],
          ['x-debug', axis.unitId],
          [correlationHeader, randomUUID()],
        ] as const) {
          yield* reject(input, at, (reply) => {
            reply.headers.set(name, value);
            return reply;
          });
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
        [correlationHeader, 'not-a-uuid'],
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
          if (index === 0 || index === 13) {
            reply.headers.set(correlationHeader, repeated);
          }
          return reply;
        }),
      );
      for (const at of [2, 15]) {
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
