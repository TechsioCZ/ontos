import { isDeepStrictEqual } from 'node:util';
import type { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, Schema } from 'effect';

import type { OperationalScope } from '../../src/operations/context.ts';
import {
  OwnerCoverageOperationKeySchema,
  OwnerReadPageSchema,
  OwnerReadRequestSchema,
  OwnerReadRowSchema,
  SearchOwnerModuleIdSchema,
} from '../../src/search/owner-coverage/contract.ts';
import type { OwnerReadContext, OwnerReadPolicy } from '../../src/search/owner-coverage/contract.ts';
import { callOkSchema, declaredCall, moduleOperation } from '../../src/sdk/index.ts';

const moduleId = 'test.catalog';
const entrypointKey = 'test.catalog.assigned';
const operation = moduleOperation({
  kind: 'read',
  path: '/reads/assigned',
  provider: { entrypointKey, moduleId, schemaVersion: '1' },
  request: OwnerReadRequestSchema,
  response: OwnerReadPageSchema,
});
interface Item {
  readonly blue: boolean;
  readonly id: string;
  readonly red: boolean;
  readonly revision: string;
  readonly title: string;
}

/** The integration test owns the transaction and runs the registered read before the private relation drops. */
export const assignedOwner = Effect.fn('SearchTest.assignedOwner')(function* assignedOwner(
  admin: PgClient.PgClient,
  scope: OperationalScope,
) {
  const { principalId, tenantId } = scope;
  yield* admin`create temporary table assigned_items (
      tenant uuid not null, assignee uuid, id text not null, title text not null, body text not null,
      blue boolean not null, red boolean not null, revision text not null, primary key (tenant, id)
    ) on commit drop`;
  yield* admin`insert into pg_temp.assigned_items values
      (${tenantId}::uuid, ${principalId}::uuid, 'item-z', 'Gamma', 'foo', true, false, '11'),
      (${tenantId}::uuid, null, 'unassigned-first', 'Aardvark', 'foo', true, true, '12'),
      (${tenantId}::uuid, ${principalId}::uuid, 'item-c', 'Beta', 'foo', false, true, '13'),
      (${tenantId}::uuid, ${principalId}::uuid, 'item-d', 'Beta', 'foo', true, true, '14'),
      (${tenantId}::uuid, ${principalId}::uuid, 'item-b', 'Beta', 'foo', true, false, '15'),
      (${tenantId}::uuid, ${principalId}::uuid, 'item-x', 'Alpha', 'foo', true, true, '16'),
      (${tenantId}::uuid, '40000000-0000-4000-8000-000000000010', 'other-assignee', 'Zulu', 'foo', true, true, '17'),
      ('50000000-0000-4000-8000-000000000001', ${principalId}::uuid, 'foreign', 'Beta', 'foo', true, true, '18'),
      (${tenantId}::uuid, ${principalId}::uuid, 'nonmatcher', 'Beta', 'bar', true, true, '19')`;
  const row = ({ blue, id, red, revision, title }: Item) =>
    Schema.decodeUnknownEffect(OwnerReadRowSchema)({
      fields: [
        { key: 'title', value: title },
        { key: 'blue', value: blue },
        { key: 'red', value: red },
      ],
      ref: { moduleId, resourceId: id, resourceType: 'test.catalog.item', tenantId },
      revision,
    });
  // The private table is immutable for this transaction. Verify against an unpaged owner read.
  const assigned = yield* admin<Item>`select id,title,blue,red,revision from pg_temp.assigned_items
      where tenant = ${tenantId}::uuid and assignee = ${principalId}::uuid and body = 'foo'
      order by title collate "C", id collate "C"`;
  const expected = yield* Effect.all(assigned.map(row));
  const consistency = { asOf: yield* DateTime.now, key: 'assigned:1', kind: 'snapshot' } as const;
  const ownerModuleId = yield* Schema.decodeUnknownEffect(SearchOwnerModuleIdSchema)(moduleId);
  const operationKey = yield* Schema.decodeUnknownEffect(OwnerCoverageOperationKeySchema)(entrypointKey);
  const request = {
    callName: 'assigned',
    predicate: { assignee: principalId, term: 'foo' },
    sort: ['title', 'id'],
    time: { kind: 'current' },
  } as const;
  const context = (truncate: boolean): OwnerReadContext => ({
    call: (name: string, ...args: readonly unknown[]) =>
      Effect.gen(function* readItems() {
        const input = yield* Schema.decodeUnknownEffect(Schema.toType(OwnerReadRequestSchema))(args[0]);
        if (
          name !== request.callName ||
          !isDeepStrictEqual(input.predicate, request.predicate) ||
          !isDeepStrictEqual(input.sort, request.sort) ||
          input.binding.time.kind !== 'current'
        ) {
          return yield* Effect.die('Unexpected assigned owner operation');
        }
        const offset = input.cursor === undefined ? 0 : 3;
        if (offset !== 0 && (input.cursor !== 'assigned:3' || !isDeepStrictEqual(input.consistency, consistency))) {
          return yield* Effect.die('Invalid assigned cursor');
        }
        const items = yield* admin<Item>`select id,title,blue,red,revision from pg_temp.assigned_items
          where tenant = ${tenantId}::uuid and assignee = ${principalId}::uuid and body = ${request.predicate.term}::text
          order by title collate "C", id collate "C" limit 4 offset ${offset}::integer`;
        return yield* Schema.decodeUnknownEffect(OwnerReadPageSchema.pipe(Schema.toType, callOkSchema))({
          _tag: 'Ok',
          value: {
            coverage: {
              binding: input.binding,
              consistency,
              evidenceRef: 'assigned:current',
              kind: 'owner-set',
              operationKey,
              ownerModuleId,
            },
            kind: 'page',
            position: !truncate && items.length > 3 ? { cursor: 'assigned:3', kind: 'more' } : { kind: 'end' },
            rows: yield* Effect.all(items.slice(0, 3).map(row)),
          },
        });
      }).pipe(Effect.orDie),
    configurationRevision: 'catalog:1',
    consumer: 'ontos-search',
    consumerScope: 'staff:catalog',
    purpose: 'structured-read',
    scope,
  });
  const subject = (ctx: OwnerReadContext) =>
    ctx.scope.tenantId === tenantId &&
    ctx.scope.principalId === principalId &&
    ctx.scope.authBindingId === scope.authBindingId;
  const policy: OwnerReadPolicy = {
    authorizeCurrent: (ctx) =>
      Effect.succeed(subject(ctx) ? { kind: 'allowed', scopeRevision: 'assigned:1' } : { kind: 'denied' }),
    authorizeRow: ({ ref }, ctx) =>
      Effect.succeed(subject(ctx) && expected.some((item) => isDeepStrictEqual(item.ref, ref)) ? 'allowed' : 'denied'),
    validateRequest: (name, input) =>
      Effect.succeed(
        name === request.callName &&
          input.time.kind === 'current' &&
          isDeepStrictEqual(input.predicate, request.predicate) &&
          isDeepStrictEqual(input.sort, request.sort)
          ? 'valid'
          : 'unsupported',
      ),
    verifyCoverage: (coverage, ctx, { endOfSet, rows }) =>
      Effect.succeed(
        subject(ctx) &&
          coverage.evidenceRef === 'assigned:current' &&
          isDeepStrictEqual(coverage.consistency, consistency) &&
          endOfSet === (rows.length === expected.length) &&
          isDeepStrictEqual(rows, expected.slice(0, rows.length))
          ? 'valid'
          : 'invalid',
      ),
    verifyRow: (candidate, time, ctx, basis) =>
      Effect.succeed(
        subject(ctx) &&
          time.kind === 'current' &&
          isDeepStrictEqual(basis, consistency) &&
          expected.some((item) => isDeepStrictEqual(item, candidate))
          ? 'valid'
          : 'invalid',
      ),
  };
  const calls = { assigned: declaredCall(operation, 'search.assigned') };
  return { calls, context, policy, request };
});
