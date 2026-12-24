import { v1 } from '@authzed/authzed-node';
import { Effect, Result } from 'effect';
import { expect, it } from 'effect-rstest';

import { capabilityObjectId } from '../../src/access/compiler/object-id.ts';
import { makeAccessProjectionCompiler } from '../../src/access/compiler/spice-db-compiler.ts';
import { toSpiceDbRelationship } from '../../src/access/compiler/spicedb-relationship.ts';
import { SCOPE, TENANT } from './access-compiler-fixtures.ts';

const row = (index: number, snapshot = 'snapshot') =>
  v1.ReadRelationshipsResponse.create({
    afterResultCursor: { token: `after-${index}` },
    readAt: { token: snapshot },
    relationship: toSpiceDbRelationship({
      relation: 'scope',
      resourceId: capabilityObjectId(TENANT, SCOPE, `test.read.${index}`),
      resourceType: 'access_capability',
      subject: { objectId: SCOPE, objectType: 'access_scope' },
    }),
  });

const read = (page: (request: v1.ReadRelationshipsRequest) => readonly v1.ReadRelationshipsResponse[]) =>
  makeAccessProjectionCompiler({
    close: () => {},
    readRelationships: (request) =>
      Effect.sync(() =>
        request.relationshipFilter?.resourceType === 'access_capability' &&
        request.relationshipFilter.optionalRelation === 'scope'
          ? page(request)
          : [],
      ),
    writeRelationships: () => Effect.die('unexpected write'),
  }).readProjection([TENANT]);

it.effect('reads a full page through the final cursor with the identical SpiceDB filter and consistency', () =>
  Effect.gen(function* readAll() {
    const requests: v1.ReadRelationshipsRequest[] = [];
    const rows = yield* read((request) => {
      requests.push(request);
      if (requests.length === 1) {
        return Array.from({ length: request.optionalLimit }, (_, i) => row(i));
      }
      return [row(request.optionalLimit)];
    });
    const [first] = requests;
    if (first === undefined) {
      throw new Error('missing first page');
    }
    expect(first.optionalLimit).toBeGreaterThan(0);
    expect(requests).toEqual([first, { ...first, optionalCursor: { token: `after-${first.optionalLimit - 1}` } }]);
    expect(rows).toHaveLength(first.optionalLimit + 1);
    expect(rows.at(-1)?.resourceId).toBe(capabilityObjectId(TENANT, SCOPE, `test.read.${first.optionalLimit}`));
  }),
);

it.effect('refuses partial reads when a continuation loses its cursor, repeats a page or changes snapshot', () =>
  Effect.gen(function* partialReads() {
    for (const problem of ['missing', 'repeat', 'snapshot']) {
      let calls = 0;
      const result = yield* Effect.result(
        read(({ optionalLimit }) => {
          calls += 1;
          if (calls > 2) {
            throw new Error('non-advancing page');
          }
          if (calls === 2 && problem === 'snapshot') {
            return [row(optionalLimit, 'changed')];
          }
          const last = row(0);
          if (problem === 'missing') {
            delete last.afterResultCursor;
          }
          return Array.from({ length: optionalLimit }, () => last);
        }),
      );
      expect(Result.isFailure(result) && result.failure[0]?.code).toBe('access_projection_unavailable');
    }
  }),
);
