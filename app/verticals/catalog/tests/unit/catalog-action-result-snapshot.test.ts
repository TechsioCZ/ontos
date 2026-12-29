import { ActionAlreadyCommitted, ActionRuntime, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { ActionRuntimeService } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { recoverCatalogActionResult } from '../../src/api/catalog-action-result-recovery.ts';
import { catalogResultSnapshots } from '../../src/database/schema.ts';
import { catalogActionResultSnapshotForScope } from '../../src/persistence/catalog-action-result-snapshot.ts';
import { CatalogPersistenceConflict, CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';

/* oxlint-disable sonarjs/no-nested-functions -- Typed JSONB test codec and narrowly mocked Drizzle query builders require these shapes. owner: Catalog #478; remove with a shared transaction fixture. expires: 2027-03-31. */

const tenantId = '00000000-0000-4000-8000-000000000001';
const principalId = '00000000-0000-4000-8000-000000000002';
const identity = {
  actionInvocationId: '00000000-0000-4000-8000-000000000003',
  actionKey: 'commerce.catalog.create-product',
  schemaVersion: 1,
};
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:snapshot-test:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'snapshot-test',
};
const productIdSchema = Schema.String.pipe(Schema.brand('ProductId'));
const resultSchema = Schema.Struct({ productId: productIdSchema });
const codec = {
  decode: Schema.decodeUnknownEffect(resultSchema),
  encode: Schema.encodeEffect(resultSchema),
};
const productId = Schema.decodeUnknownSync(productIdSchema)('product-1');
const otherProductId = Schema.decodeUnknownSync(productIdSchema)('product-2');
const existing = { ...identity, actingPrincipalId: principalId, encodedResult: { productId: 'product-1' }, tenantId };

const transaction = (
  options: {
    existing?: typeof catalogResultSnapshots.$inferInsert;
    readUnavailable?: boolean;
  } = {},
) => {
  let stored = options.existing;
  const writes: (typeof catalogResultSnapshots.$inferInsert)[] = [];
  const database = {
    insert: (table: typeof catalogResultSnapshots) => {
      expect(table).toBe(catalogResultSnapshots);
      return {
        values: (row: typeof catalogResultSnapshots.$inferInsert) => ({
          onConflictDoNothing: () => ({
            returning: () => {
              writes.push(row);
              if (stored !== undefined) {
                return Effect.succeed([]);
              }
              stored = row;
              return Effect.succeed([row]);
            },
          }),
        }),
      };
    },
    select: () => ({
      from: (table: typeof catalogResultSnapshots) => {
        expect(table).toBe(catalogResultSnapshots);
        return {
          where: () => ({
            limit: () =>
              options.readUnavailable === true
                ? Effect.fail(new Error('database unavailable'))
                : Effect.succeed(stored === undefined ? [] : [stored]),
          }),
        };
      },
    }),
  };
  // @ts-expect-error Focused mock implements only the snapshot query chains.
  const tx: Parameters<typeof catalogActionResultSnapshotForScope>[0] = database;
  return { service: catalogActionResultSnapshotForScope(tx, scope, codec), tx, writes };
};

describe('Catalog Action result snapshot', () => {
  it.effect('writes the typed result in the supplied scoped transaction', () =>
    Effect.gen(function* writesSnapshot() {
      const { service, writes } = transaction();
      const value = { productId };
      expect(yield* service.insert(identity, value)).toEqual(value);
      expect(writes).toEqual([
        expect.objectContaining({
          actingPrincipalId: principalId,
          actionInvocationId: identity.actionInvocationId,
          actionKey: identity.actionKey,
          encodedResult: value,
          schemaVersion: 1,
          tenantId,
        }),
      ]);
    }),
  );

  it.effect('returns a typed same-invocation replay without replacing the stored row', () =>
    Effect.gen(function* replaysSnapshot() {
      const { service } = transaction({ existing });
      expect(yield* service.insert(identity, { productId })).toEqual({ productId });
    }),
  );

  it.effect('rejects divergent replay and principal mismatch', () =>
    Effect.gen(function* rejectsDivergence() {
      const { service, tx } = transaction({ existing });
      const divergent = yield* Effect.flip(service.insert(identity, { productId: otherProductId }));
      expect(Schema.is(CatalogPersistenceConflict)(divergent)).toBe(true);
      const wrongPrincipal = catalogActionResultSnapshotForScope(
        tx,
        { ...scope, principalId: '00000000-0000-4000-8000-000000000099' },
        codec,
      );
      const denied = yield* Effect.flip(wrongPrincipal.read(identity));
      expect(Schema.is(CatalogPersistenceUnavailable)(denied)).toBe(true);
    }),
  );

  it.effect('recovers the original committed result after a divergent write without replaying the Action', () =>
    Effect.gen(function* originalResult() {
      const { service, tx, writes } = transaction();
      const original = { productId: yield* Schema.decodeUnknownEffect(productIdSchema)('original') };
      yield* service.insert(identity, original);
      let resolutions = 0;
      let actionRuns = 0;
      const runtime: ActionRuntimeService = {
        resolveActionCommit: () => {
          resolutions += 1;
          return Effect.fail(
            new ActionAlreadyCommitted({
              code: 'action_already_committed',
              invocationId: identity.actionInvocationId,
              reason: 'committed',
            }),
          );
        },
        resolveActionExecution: () => Effect.die('Action execution recovery is outside this fixture'),
        runAction: () => {
          actionRuns += 1;
          return Effect.die('Action must not replay');
        },
      };
      const recover = (requestedScope: typeof scope, requestedIdentity = identity) =>
        recoverCatalogActionResult(tx, requestedScope, requestedIdentity, codec).pipe(
          Effect.provideService(ActionRuntime, runtime),
        );
      expect(yield* recover(scope)).toEqual({ result: { productId: 'original' }, status: 'committed' });
      expect(resolutions).toBe(1);
      expect(yield* recover({ ...scope, tenantId: '00000000-0000-4000-8000-000000000099' })).toEqual({
        status: 'unavailable',
      });
      expect(yield* recover(scope, { ...identity, schemaVersion: 2 })).toEqual({ status: 'unavailable' });
      expect(writes).toHaveLength(1);

      const different = { productId: yield* Schema.decodeUnknownEffect(productIdSchema)('different-payload-result') };
      const conflict = yield* Effect.flip(service.insert(identity, different));
      expect(Schema.is(CatalogPersistenceConflict)(conflict)).toBe(true);
      expect(yield* recover(scope)).toEqual({ result: { productId: 'original' }, status: 'committed' });
      expect(actionRuns).toBe(0);
    }),
  );

  it.effect('fails closed for a missing or undecodable result', () =>
    Effect.gen(function* failsClosed() {
      const { service: missingService } = transaction();
      expect(Schema.is(CatalogPersistenceUnavailable)(yield* Effect.flip(missingService.read(identity)))).toBe(true);
      const { service: malformedService } = transaction({
        existing: { ...identity, actingPrincipalId: principalId, encodedResult: { wrong: true }, tenantId },
      });
      expect(Schema.is(CatalogPersistenceUnavailable)(yield* Effect.flip(malformedService.read(identity)))).toBe(true);
    }),
  );

  it.effect('does not turn a failed snapshot read into an absent or committed result', () =>
    Effect.gen(function* unavailableRead() {
      const { service } = transaction({ readUnavailable: true });
      expect(Schema.is(CatalogPersistenceUnavailable)(yield* Effect.flip(service.read(identity)))).toBe(true);
    }),
  );
});
