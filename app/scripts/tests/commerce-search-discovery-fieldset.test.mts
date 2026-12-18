import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import { HttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';
import { discoveryFieldsetRevision } from '../integration/support/commerce-search-discovery-fieldset.mts';
import { runDiscoveryGroups } from '../integration/support/commerce-search-discovery-groups.mts';
import { runFieldset } from './commerce-search-discovery-fieldset.spec.mts';
import { compositionRevision } from './support/commerce-search-discovery-configuration.spec.mts';
import { groupClient, groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';
import { tenants } from './support/commerce-search-discovery-tenants.spec.mts';

const fixture = Effect.gen(function* fixture() {
  const projectionRevision = `${randomUUID()}:2:4:0`;
  const groupsProof = yield* runDiscoveryGroups({ ...groupFixture, projectionRevision }).pipe(
    Effect.provideService(HttpClient.HttpClient, groupClient(false)),
  );
  return {
    catalog: groupFixture.catalog,
    composition: { revision: compositionRevision },
    englishProjectionRevision: `${randomUUID()}:2:4:0`,
    groupsProof,
    projectionRevision,
    tenants,
  };
});

describe('Tenant B Content title field activation', () => {
  it.effect('binds the opaque revision to the deployment, groups, tenants and projection lanes', () =>
    Effect.gen(function* binding() {
      const input = yield* fixture;
      const other = yield* fixture;
      const proof = yield* runFieldset(input);
      expect(Reflect.ownKeys(proof)).toStrictEqual([]);
      expect(discoveryFieldsetRevision(proof, input)).toMatch(/^[a-f0-9]{64}$/u);
      expect(discoveryFieldsetRevision({ ...proof }, input)).toBeNull();
      for (const patch of [
        { catalog: { ...input.catalog } },
        { composition: { revision: 'c'.repeat(64) } },
        { groupsProof: other.groupsProof },
        { projectionRevision: other.projectionRevision },
        { englishProjectionRevision: other.englishProjectionRevision },
        { tenants: { ...tenants, first: { ...tenants.first, tenantId: randomUUID() } } },
        { tenants: { ...tenants, second: { ...tenants.second, tenantId: randomUUID() } } },
        { tenants: { ...tenants, second: { ...tenants.second, projectionRevision: other.projectionRevision } } },
        {
          tenants: {
            ...tenants,
            second: { ...tenants.second, englishProjectionRevision: other.englishProjectionRevision },
          },
        },
      ]) {
        expect(discoveryFieldsetRevision(proof, { ...input, ...patch })).toBeNull();
      }
    }),
  );
  it.effect('rejects cross-tenant hits, loss of A and stale B hits on either route', () =>
    Effect.gen(function* replay() {
      const input = yield* fixture;
      for (const [from, to] of [
        [0, 2],
        [1, 3],
        [2, 7],
        [3, 8],
        [2, 5],
        [3, 6],
      ] as const) {
        let saved: Reply['body'] | undefined;
        yield* Effect.flip(
          runFieldset(input, (index, reply) => {
            if (index === from) {
              saved = reply.body;
            }
            return index === to && saved !== undefined ? { ...reply, body: saved } : reply;
          }),
        );
      }
    }),
  );
  it.effect('requires a disabled Content group, not an empty one, and keeps Categories and the publication', () =>
    Effect.gen(function* controls() {
      const input = yield* fixture;
      for (const [at, patch] of [
        [4, { kind: 'ARTICLE' }],
        [9, { revisionId: randomUUID() }],
        [9, { title: 'Jiný průvodce' }],
        [5, { content: { items: [], state: 'ready' } }],
        [7, { content: { items: [], state: 'ready' } }],
        [7, { categories: { state: 'disabled' } }],
        [
          8,
          {
            groups: [
              { group: 'PRODUCTS', items: [] },
              { group: 'CATEGORIES', items: [] },
              { group: 'CONTENT', items: [] },
            ],
          },
        ],
      ] as const) {
        yield* Effect.flip(
          runFieldset(input, (index, reply) =>
            index === at ? { ...reply, body: { ...reply.body, ...patch } } : reply,
          ),
        );
      }
    }),
  );
});
