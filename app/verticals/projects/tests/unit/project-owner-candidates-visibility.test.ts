import { NodeCrypto } from '@effect/platform-node';
import { ReadPermissionUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { TestAccessOutcome } from '@app/core-runtime/testing/access-gate';
import { getReadHandler, makeReadTestHarness } from '@app/core-runtime/testing/reads';
import type { ReadTestOwnerQuery } from '@app/core-runtime/testing/reads';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { projectsBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { projectOwnerCandidatesRead } from '../../src/api/project-owner-candidates.read.ts';

const NAME_GRANT = 'projects.core.project.owner-candidates.personal.read';
const principalId = '30000000-0000-4000-8000-000000000001';
const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '11111111-1111-4111-8111-111111111111',
    authContextRef: 'better-auth-session:owner-candidates',
    authMethod: 'session',
    principalId: '22222222-2222-4222-8222-222222222222',
    tenantId: '33333333-3333-4333-8333-333333333333',
  }),
  correlationId: 'owner-candidates',
};

/** The real Read lifecycle, factory and handler over a scripted gate and scripted SQL. */
const search = (query: string, nameGrant: TestAccessOutcome) =>
  Effect.gen(function* searchOwnerCandidates() {
    const harness = yield* makeReadTestHarness({
      access: { [NAME_GRANT]: nameGrant, 'projects.core.project.owner-candidates.read': 'allowed' },
      executeOwnerQuery: () => Effect.succeed([{ displayName: 'Ada Lovelace', principalId }]),
      operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-01T12:00:00.000Z')),
      ownerAuthorizationDecision: 'allowed',
      ownerRegistration: projectsBackendRegistration,
      scope,
    });
    const result = yield* harness.runtime
      .runRead({
        input: { prefix: 'ONT', query },
        principal: scope,
        registration: projectOwnerCandidatesRead,
        transport: { correlationId: scope.correlationId },
      })
      .pipe(Effect.result);
    return { ownerQueries: harness.snapshot().ownerQueries, result };
  }).pipe(Effect.scoped);

const statementOf = (queries: readonly ReadTestOwnerQuery[]) => queries.map(({ params, sql }) => ({ params, sql }));
const orderingOf = (queries: readonly ReadTestOwnerQuery[]) => queries[0]?.sql.split(' order by ')[1];

it.layer(NodeCrypto.layer)('Project Owner candidate name visibility', (suite) => {
  suite.effect('ignores the query and orders by the opaque id when the name field is denied', () =>
    Effect.gen(function* deniedName() {
      const first = yield* search('Ada', 'denied');
      const second = yield* search('no such person', 'denied');
      expect(statementOf(second.ownerQueries)).toEqual(statementOf(first.ownerQueries));
      expect(first.ownerQueries[0]?.sql).not.toContain('ilike');
      expect(orderingOf(first.ownerQueries)).toBe('"core"."principals"."principal_id" asc limit $4');
      // The admitted person stays listed as an opaque reference, never as an empty result.
      expect(yield* Effect.fromResult(first.result)).toEqual({ candidates: [{ principalId }] });
    }),
  );

  suite.effect('matches, orders and returns the name when the name field is granted', () =>
    Effect.gen(function* grantedName() {
      const granted = yield* search('Ada', 'allowed');
      expect(granted.ownerQueries[0]?.params).toContain('%Ada%');
      expect(orderingOf(granted.ownerQueries)).toBe(
        '"core"."principals"."display_name" asc, "core"."principals"."principal_id" asc limit $5',
      );
      expect(yield* Effect.fromResult(granted.result)).toEqual({
        candidates: [{ displayName: 'Ada Lovelace', principalId }],
      });
    }),
  );

  suite.effect('runs no candidate query when the name decision is unavailable', () =>
    Effect.gen(function* unavailableName() {
      const unavailable = yield* search('Ada', 'unavailable');
      expect(unavailable.ownerQueries).toEqual([]);
      const failure = yield* Effect.fromResult(unavailable.result).pipe(Effect.flip);
      expect(Schema.is(ReadPermissionUnavailable)(failure)).toBe(true);
    }),
  );
});

it.effect('treats a missing field decision as a denial', () =>
  Effect.gen(function* missingDecision() {
    const asked: boolean[] = [];
    yield* getReadHandler(projectOwnerCandidatesRead)(
      { prefix: 'ONT', query: 'Ada' },
      {
        readKey: projectOwnerCandidatesRead.descriptor.readKey,
        scope,
        services: {
          candidates: (_query, { matchDisplayName }) =>
            Effect.sync(() => {
              asked.push(matchDisplayName);
              return [];
            }),
          check: () => Effect.die('unused eligibility check'),
        },
      },
    );
    expect(asked).toEqual([false]);
  }),
);
