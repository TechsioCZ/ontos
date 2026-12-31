import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { NodeCrypto } from '@effect/platform-node';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { Effect, Layer, Logger, Option, References, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ProvisionSourceStockItemsBulkPayloadSchema } from '../../shared/actions/provision-source-stock-items-bulk.ts';
import { ProvisionSourceStockItemPayloadSchema } from '../../shared/domain/source-provisioning.ts';
import { provisionSourceStockItemsBulkRequestIdentity } from '../../shared/source-request-identity.ts';
import {
  handleProvisionSourceStockItemsBulk,
  provisionSourceStockItemsBulkAction,
} from '../../src/actions/provision-source-stock-items-bulk.action.ts';
import type { ProvisionSourceStockItemsBulkServices } from '../../src/actions/provision-source-stock-items-bulk.action.ts';
import type { SourceStockItemProvisioningPorts } from '../../src/services/source-provisioning.service.ts';
import { sourceProvisioningPorts } from '../../src/actions/provision-source-stock-item.action.ts';
import { sourceProvisioningUnavailable } from '../../src/persistence/source-provisioning-repository.ts';
import { ledgerScope, recordStatements } from '../support/statement-ledger.ts';
import { inventoryTables, provisionInputOf, provisioningInvocationOf } from '../support/source-import-ledger-world.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const itemOf = (index: number) => ({
  itemKey: BulkOwnerActionItemKeySchema.make(`effect-${index}`),
  payload: provisionInputOf(index, 1),
});
const encode = Schema.encodeUnknownSync(ProvisionSourceStockItemsBulkPayloadSchema);
const accepts = (items: readonly ReturnType<typeof itemOf>[]) =>
  Option.isSome(Schema.decodeUnknownOption(ProvisionSourceStockItemsBulkPayloadSchema)({ items }));
const indexes = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

const outage = () =>
  sourceProvisioningUnavailable(
    Object.assign(new Error(`insert failed, params: ${provisionInputOf(1, 1).itemKey}`), { code: '58030' }),
  );
const otherTenant = '99999999-9999-4999-8999-999999999999';
const compositionRevision = 'a'.repeat(64);
const unused = () => Effect.die('No item of this test is provisioned');

const itemByItem: ProvisionSourceStockItemsBulkServices['attemptEach'] = (items, attempt) =>
  Effect.forEach(items, (item) => Effect.result(attempt(item)), { concurrency: 1 });
const portsWithOutage =
  (
    ports: SourceStockItemProvisioningPorts,
    outages: ReadonlyMap<string, ReturnType<typeof outage>>,
  ): ProvisionSourceStockItemsBulkServices['portsOf'] =>
  (itemKey) => {
    const failure = outages.get(itemKey);
    return failure === undefined
      ? ports
      : { ...ports, policies: { ...ports.policies, findByRef: () => Effect.fail(failure) } };
  };

/** Runs the items on the real ports, but the ones named here find the database gone, and keeps what the call logged. */
const callWithOutage = Effect.fn('ProvisionStockItemsBulkTest.callWithOutage')(function* callWithOutage(
  items: readonly ReturnType<typeof itemOf>[],
  outages: ReadonlyMap<string, ReturnType<typeof outage>>,
) {
  const logged: string[] = [];
  const logger = Logger.make(({ fiber, message }) => {
    logged.push(JSON.stringify([message, fiber.getRef(References.CurrentLogAnnotations)]));
  });
  const { value } = yield* recordStatements(inventoryTables({ items: 0, locations: 1 }), (transaction) =>
    Effect.gen(function* run() {
      const ports = yield* sourceProvisioningPorts(transaction, ledgerScope, compositionRevision);
      return yield* handleProvisionSourceStockItemsBulk(
        { items },
        {
          actionInvocationId: provisioningInvocationOf(1),
          addDomainEvent: unused,
          addOutboxMessage: unused,
          compositionRevision,
          recordAuditEvidence: () => Effect.void,
          recordDataAccess: () => Effect.void,
          scope: ledgerScope,
          services: { attemptEach: itemByItem, portsOf: portsWithOutage(ports, outages) },
        },
      ).pipe(Effect.result);
    }),
  ).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])));
  return { logged, result: value };
});

it('takes one to sixteen ERP items, each under a key of its own', () => {
  expect(accepts([])).toBe(false);
  expect(accepts(indexes(1).map(itemOf))).toBe(true);
  expect(accepts(indexes(16).map(itemOf))).toBe(true);
  expect(accepts(indexes(17).map(itemOf))).toBe(false);
  expect(accepts([itemOf(1), { ...itemOf(2), itemKey: itemOf(1).itemKey }])).toBe(false);
});

it.layer(Layer.merge(NodeCrypto.layer, UnrecordedStaffWritersLive), { excludeTestServices: true })((suite) => {
  suite.effect('names an item the database could not answer by its code, never by its statement or payload', () =>
    Effect.gen(function* partial() {
      const foreign = itemOf(2);
      const foreignPayload = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemPayloadSchema)({
        ...foreign.payload,
        catalogSelection: {
          productRef: { ...foreign.payload.catalogSelection.productRef, tenantId: otherTenant },
          variantRef: { ...foreign.payload.catalogSelection.variantRef, tenantId: otherTenant },
        },
        policyRef: { ...foreign.payload.policyRef, tenantId: otherTenant },
      });
      const { logged, result } = yield* callWithOutage(
        [itemOf(1), { ...foreign, payload: foreignPayload }, itemOf(3)],
        new Map([['effect-1', outage()]]),
      );
      expect(Result.getOrThrow(result).items.map(({ outcome }) => outcome)).toEqual([
        'UNAVAILABLE',
        'REFUSED',
        'COMPLETED',
      ]);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain('effect-1');
      expect(logged[0]).toContain('58030');
      expect(logged[0]).not.toContain(provisionInputOf(1, 1).itemKey);
      expect(logged[0]).not.toContain('params');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('fails a call that settled no item, so nothing is saved under its key', () =>
    Effect.gen(function* none() {
      const { logged, result } = yield* callWithOutage(
        [itemOf(1), itemOf(2)],
        new Map([
          ['effect-1', outage()],
          ['effect-2', sourceProvisioningUnavailable('No receipt')],
        ]),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(logged).toHaveLength(2);
      expect(logged[1]).toContain('NONE');
      expect(logged[1]).not.toContain('No receipt');
    }).pipe(withStandInDatabaseClock),
  );
});

it.effect('states the identity Core hashes for the request, and refuses a payload with anything beside it', () =>
  Effect.gen(function* identity() {
    const payload = encode({ items: [itemOf(1), itemOf(2)] });
    const stated = yield* provisionSourceStockItemsBulkRequestIdentity(payload);
    const { descriptor } = provisionSourceStockItemsBulkAction;
    expect(stated).toEqual({
      actionKey: descriptor.actionKey,
      normalizedPayload: payload,
      owningModuleKey: descriptor.owningModuleKey,
      schemaVersion: descriptor.schemaVersion,
      target: {},
    });
    const more = yield* provisionSourceStockItemsBulkRequestIdentity({ ...payload, extra: true }).pipe(Effect.result);
    expect(Result.isFailure(more)).toBe(true);
  }),
);
