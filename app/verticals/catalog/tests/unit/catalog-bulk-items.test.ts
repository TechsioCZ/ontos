import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Logger, References, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CreateProductPayloadSchema } from '../../shared/actions/create-product.ts';
import { ProductPersistenceConflict } from '../../shared/domain/product-errors.ts';
import {
  assignSkusBulkRequestIdentity,
  createProductsBulkRequestIdentity,
  setProductLocalizedFactsBulkRequestIdentity,
  setVariantLocalizedFactsBulkRequestIdentity,
} from '../../shared/domain/native-action-request-identity.ts';
import { assignSkuAction } from '../../src/actions/assign-sku.action.ts';
import { assignSkusBulkAction } from '../../src/actions/assign-skus-bulk.action.ts';
import { createProductAction, createProductServiceFactory } from '../../src/actions/create-product.action.ts';
import { createProductsBulkAction, handleCreateProductsBulk } from '../../src/actions/create-products-bulk.action.ts';
import { setProductLocalizedFactsAction } from '../../src/actions/set-product-localized-facts.action.ts';
import { setProductLocalizedFactsBulkAction } from '../../src/actions/set-product-localized-facts-bulk.action.ts';
import { setVariantLocalizedFactsAction } from '../../src/actions/set-variant-localized-facts.action.ts';
import { setVariantLocalizedFactsBulkAction } from '../../src/actions/set-variant-localized-facts-bulk.action.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import { runCatalogBulkItems } from '../../src/services/catalog-bulk-items.service.ts';
import { CatalogItemSavepoints } from '../../src/services/catalog-item-savepoints.service.ts';
import { ledgerScope, recordStatements } from '../support/import-statement-ledger.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const actionInvocationId = '00000005-0000-4000-8000-000000000001';
const itemKeyOf = (name: string) => BulkOwnerActionItemKeySchema.make(`effect-${name}`);
const itemByItem: CatalogItemSavepoints['Service']['attemptEach'] = Effect.fnUntraced(
  function* itemByItem(items, attempt, ahead) {
    if (ahead !== undefined) {
      yield* Effect.result(ahead);
    }
    return yield* Effect.forEach(items, (item) => Effect.result(attempt(item)), { concurrency: 1 });
  },
);
const outage = () =>
  Object.defineProperty(
    new CatalogPersistenceUnavailable({ code: 'catalog_persistence_unavailable', reason: 'Not reachable' }),
    'cause',
    { value: Object.assign(new Error('insert failed, params: SECRET-NAME'), { code: '40001' }) },
  );
const refusal = new ProductPersistenceConflict({
  code: 'product_persistence_conflict',
  conflict: 'PRODUCT_ID',
  reason: 'Taken',
});
const unused = () => Effect.die('No outbox message is expected');

const contextOf = <Services>(services: Services) => {
  const evidence: Readonly<Record<string, Schema.Json>>[] = [];
  return {
    context: {
      actionInvocationId,
      addDomainEvent: () => Effect.succeed(Object.create(null)),
      addOutboxMessage: unused,
      compositionRevision: 'a'.repeat(64),
      recordAuditEvidence: (stated: Readonly<Record<string, Schema.Json>>) =>
        Effect.sync(() => {
          evidence.push(stated);
        }),
      recordDataAccess: () => Effect.void,
      scope: ledgerScope,
      services,
    },
    evidence,
  };
};

const EndSchema = Schema.Literals(['done', 'lost', 'outage', 'refused']);
type End = typeof EndSchema.Type;
const endAs = (
  end: End,
  { actionInvocationId: id }: { readonly actionInvocationId: string },
): Effect.Effect<string, CatalogPersistenceUnavailable | ProductPersistenceConflict> => {
  if (end === 'outage') {
    return Effect.fail(outage());
  }
  return end === 'refused' ? Effect.fail(refusal) : Effect.succeed(end === 'lost' ? end : id);
};
/** Runs items that end as named; the result of a `lost` one cannot be kept. */
const callEnding = Effect.fn('CatalogBulkItemsTest.callEnding')(function* callEnding(...ends: readonly End[]) {
  const kept: string[] = [];
  const logged: string[] = [];
  const logger = Logger.make(({ fiber, message }) => {
    logged.push(JSON.stringify([message, fiber.getRef(References.CurrentLogAnnotations)]));
  });
  const { context, evidence } = contextOf({
    captureResult: (id: string, value: string) =>
      value === 'lost'
        ? Effect.fail(new Error('No snapshot'))
        : Effect.sync(() => {
            kept.push(id);
          }),
  });
  const result = yield* runCatalogBulkItems(
    {
      handle: endAs,
      items: ends.map((payload, index) => ({ itemKey: itemKeyOf(String(index)), payload })),
      refusals: ProductPersistenceConflict,
    },
    context,
  ).pipe(
    Effect.result,
    Effect.provideService(CatalogItemSavepoints, { attemptEach: itemByItem }),
    Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
  );
  return { evidence, kept, logged, result };
});

it.effect('answers every item by itself and keeps a completed result under the id of its own item', () =>
  Effect.gen(function* mixed() {
    const { evidence, kept, logged, result } = yield* callEnding('done', 'refused', 'outage', 'done');
    const { items } = Result.getOrThrow(result);
    expect(items.map(({ outcome }) => outcome)).toEqual(['COMPLETED', 'REFUSED', 'UNAVAILABLE', 'COMPLETED']);
    expect(items.flatMap((item) => (item.outcome === 'COMPLETED' ? [item.result] : []))).toEqual(kept);
    expect(new Set([...kept, actionInvocationId]).size).toBe(3);
    expect(evidence).toMatchObject([{ completed: 2, itemCount: 4, refused: 1, unavailable: 1 }]);
    // The log names the item and PostgreSQL's code, never the statement or what it carried.
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('effect-2');
    expect(logged[0]).toContain('40001');
    expect(logged[0]).not.toContain('SECRET-NAME');
  }),
);

it.effect('fails a call that settled no item, and commits one that settled a refusal', () =>
  Effect.gen(function* none() {
    expect(Result.isFailure((yield* callEnding('outage', 'outage')).result)).toBe(true);
    expect(Result.isSuccess((yield* callEnding('outage', 'refused')).result)).toBe(true);
  }),
);

it.effect('ends the whole call when the result of a completed item cannot be kept', () =>
  Effect.gen(function* lost() {
    // Its events are collected by then, so answering the item as unavailable would publish what was rolled back.
    const { evidence, result } = yield* callEnding('done', 'lost');
    expect(Result.isFailure(result)).toBe(true);
    expect(evidence).toEqual([]);
  }),
);

it.effect('reads ahead only what replaces more statements, and leaves the items to themselves when that fails', () =>
  Effect.gen(function* failedRead() {
    const logged: string[] = [];
    const logger = Logger.make(({ fiber, message }) => {
      logged.push(JSON.stringify([message, fiber.getRef(References.CurrentLogAnnotations)]));
    });
    const asked: number[] = [];
    const { context } = contextOf({ captureResult: () => Effect.void });
    const replies = yield* Effect.forEach(
      [2, 3],
      (replaces) =>
        runCatalogBulkItems(
          {
            ahead: {
              read: Effect.sync(() => asked.push(replaces)).pipe(Effect.andThen(Effect.fail(outage()))),
              reads: 1,
              replaces,
            },
            handle: endAs,
            items: [0, 1].map((index) => ({ itemKey: itemKeyOf(String(index)), payload: 'done' as const })),
            refusals: ProductPersistenceConflict,
          },
          context,
        ),
      { concurrency: 1 },
    ).pipe(
      Effect.provideService(CatalogItemSavepoints, { attemptEach: itemByItem }),
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
    );
    // The savepoint of the read is a statement too: one read for two is no gain.
    expect(asked).toEqual([3]);
    expect(replies.flatMap(({ items }) => items.map(({ outcome }) => outcome))).toEqual(
      Array.from({ length: 4 }, () => 'COMPLETED'),
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('40001');
    expect(logged[0]).not.toContain('SECRET-NAME');
  }),
);

const cardOf = (index: number) => ({
  itemKey: itemKeyOf(`card-${index}`),
  payload: Schema.decodeUnknownSync(CreateProductPayloadSchema)({
    name: `Card ${index}`,
    sourceCorrelation: {
      initialVariantRecordId: `variant:${index}`,
      issuerId: 'erp',
      mappingRevision: 'v1',
      recordId: `product:${index}`,
      recordNamespace: 'cards',
      routeScope: 'route',
    },
  }),
});
const createCards = (count: number) => {
  const items = Array.from({ length: count }, (_, index) => cardOf(index + 1));
  return recordStatements({}, (transaction) =>
    createProductServiceFactory(transaction, ledgerScope).pipe(
      Effect.flatMap((services) => handleCreateProductsBulk({ items }, contextOf(services).context)),
    ),
  ).pipe(Effect.provideService(CatalogItemSavepoints, { attemptEach: itemByItem }));
};

it.layer(Layer.merge(NodeCrypto.layer, UnrecordedStaffWritersLive), { excludeTestServices: true })((suite) => {
  suite.effect(
    'creates each Product of a call with the writes of a single creation, and reads their source records once',
    () =>
      Effect.gen(function* cards() {
        const one = yield* createCards(1);
        const three = yield* createCards(3);
        expect(three.value.items.map(({ outcome }) => outcome)).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
        // Six for the Product and one for the result the item keeps.
        expect(one.statements).toHaveLength(7);
        expect(three.statements).toHaveLength(19);
      }).pipe(withStandInDatabaseClock),
  );
});

const pairs = [
  { bulk: createProductsBulkAction.descriptor, single: createProductAction.descriptor },
  { bulk: assignSkusBulkAction.descriptor, single: assignSkuAction.descriptor },
  { bulk: setProductLocalizedFactsBulkAction.descriptor, single: setProductLocalizedFactsAction.descriptor },
  { bulk: setVariantLocalizedFactsBulkAction.descriptor, single: setVariantLocalizedFactsAction.descriptor },
] as const;

for (const { bulk, single } of pairs) {
  it(`${bulk.actionKey} asks the policies of its single command and a permission of its own`, () => {
    expect(bulk.accessWorkload?.workloads).toEqual(single.accessWorkload?.workloads);
    expect(bulk.legalEntityScope).toBe(single.legalEntityScope);
    expect(bulk.auditProfile).toBe(single.auditProfile);
    expect(bulk.idempotency).toBe(single.idempotency);
    expect(bulk.accessDeclaration?.modes).toEqual(single.accessDeclaration?.modes);
    expect(bulk.accessDeclaration?.risk).toBe(single.accessDeclaration?.risk);
    expect(bulk.policies).toEqual(single.policies);
    expect(bulk.entrypoint.authorization).toEqual({ kind: 'protected' });
    expect(bulk.entrypoint.authorization).toEqual(single.entrypoint.authorization);
    // Staff need a separate grant: the single command is basic work, many records in one call are not.
    expect(bulk.accessDeclaration?.key).toBe(`${single.accessDeclaration?.key}-bulk`);
    expect(single.accessDeclaration?.placement?.level).toBe('basic');
    expect(bulk.accessDeclaration?.placement).toEqual({
      group: single.accessDeclaration?.placement?.group,
      level: 'extended',
    });
  });
}

it.effect('states no identity for a request without an item', () =>
  Effect.gen(function* empty() {
    const none = { items: [] };
    const stated = [
      yield* Effect.isSuccess(createProductsBulkRequestIdentity(none)),
      yield* Effect.isSuccess(assignSkusBulkRequestIdentity(none)),
      yield* Effect.isSuccess(setProductLocalizedFactsBulkRequestIdentity(none)),
      yield* Effect.isSuccess(setVariantLocalizedFactsBulkRequestIdentity(none)),
    ];
    expect(stated).toEqual([false, false, false, false]);
  }),
);

it.effect('states the identity Core hashes for a bulk creation', () =>
  Effect.gen(function* stated() {
    const payload = { items: [{ itemKey: 'effect-1', payload: { name: 'Card' } }] };
    const { descriptor } = createProductsBulkAction;
    expect(yield* createProductsBulkRequestIdentity(payload)).toEqual({
      actionKey: descriptor.actionKey,
      normalizedPayload: payload,
      owningModuleKey: descriptor.owningModuleKey,
      schemaVersion: descriptor.schemaVersion,
      target: {},
    });
  }),
);
