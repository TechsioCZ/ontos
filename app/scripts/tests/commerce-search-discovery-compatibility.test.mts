import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isDiscoveryCompatibilityProof } from '../integration/support/commerce-search-discovery-compatibility.mts';
import { axis, broad, browse, red, runCompatibility } from './support/commerce-search-discovery-compatibility.spec.mts';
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
  it.effect('binds both three-question stages to the same catalog, projection, receipts and axis', () =>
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
        [3, [{ ...browse, exactTarget: red.exactTarget }]],
        [0, [{ ...browse, name: 'Kameninová sada modrá' }]],
        [3, [{ ...browse, productId: limitProductIds[1] }]],
        [1, [broad]],
        [4, [wrongTarget]],
        [1, [{ ...red, matches: historical }]],
        [2, [broad]],
        [2, [red]],
        [5, []],
        [5, [red]],
        [5, [wrongTarget]],
        [5, [browse]],
        [5, [{ ...broad, matches: historical }]],
        [5, [broad, broad]],
        [4, [red, wrongTarget]],
      ] as const) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, items, total: items.length } }));
      }
      for (const at of [0, 1, 2, 3, 4, 5]) {
        yield* reject(input, at, (reply) => ({ ...reply, body: { ...reply.body, total: 2 } }));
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
        yield* reject(input, 4, (reply) => {
          reply.headers.set(name, value);
          return reply;
        });
      }
      const repeated = randomUUID();
      yield* Effect.flip(
        runCompatibility(input, (index, reply) => {
          if (index === 0 || index === 3) {
            reply.headers.set('x-correlation-id', repeated);
          }
          return reply;
        }),
      );
      for (const at of [2, 5]) {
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
