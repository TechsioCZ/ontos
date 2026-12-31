import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { Effect, Logger, References, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CompleteSourceProductPayloadSchema } from '../../shared/actions/complete-source-products-bulk.ts';
import { completeSourceProductsBulkAction } from '../../src/actions/complete-source-products-bulk.action.ts';
import { prepareSourceProductsBulkAction } from '../../src/actions/prepare-source-products-bulk.action.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import type {
  SourceProductReadiness,
  SourceProductReadinessPersistence,
} from '../../src/persistence/source-product-readiness-persistence.ts';
import { CatalogItemSavepoints } from '../../src/services/catalog-item-savepoints.service.ts';
import { completeUntouchedDrafts, stepContext } from '../../src/services/source-product-completion.service.ts';
import { ledgerScope, ledgerTenantId } from '../support/import-statement-ledger.ts';

const callId = '00000005-0000-4000-8000-000000000001';
const refOf = (resourceType: string, resourceId: string, tenantId = ledgerTenantId) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${resourceType}`,
  tenantId,
});
const command = {
  divisible: false,
  evidenceRefs: ['symmy-product:card'],
  expectedProductRevision: 1,
  expectedVariantRevision: 1,
  locale: 'cs-CZ',
  name: 'Vrut',
  productRef: refOf('product', '33333333-3333-4333-8333-333333333333'),
  reason: 'ERP product import',
  sourceProduct: {
    name: 'Vrut',
    sourceCorrelation: {
      initialVariantRecordId: 'variant:1',
      issuerId: 'erp',
      mappingRevision: 'v1',
      recordId: 'product:1',
      recordNamespace: 'cards',
      routeScope: 'route',
    },
  },
  unitRef: refOf('product-unit', '55555555-5555-4555-8555-555555555555'),
  variantRef: refOf('variant', '44444444-4444-4444-8444-444444444444'),
};
const decode = Schema.decodeUnknownEffect(CompleteSourceProductPayloadSchema, { onExcessProperty: 'error' });
const itemsOf = (...keys: readonly string[]) =>
  Effect.map(decode(command), (payload) =>
    keys.map((key) => ({ itemKey: BulkOwnerActionItemKeySchema.make(key), payload })),
  );
const idsOf = (set: readonly { readonly actionInvocationId: string }[]) =>
  set.map(({ actionInvocationId }) => actionInvocationId);
const inOneTransaction: CatalogItemSavepoints['Service']['attemptEach'] = (items, attempt) =>
  Effect.forEach(items, (item) => Effect.result(attempt(item)), { concurrency: 1 });

it.effect('names one Tenant and the source record of the Product, and nothing else', () =>
  Effect.gen(function* names() {
    const other = '99999999-9999-4999-8999-999999999999';
    expect(yield* Effect.isSuccess(decode(command))).toBe(true);
    for (const wrong of [
      { ...command, unitRef: { ...command.unitRef, tenantId: other } },
      { ...command, variantRef: { ...command.variantRef, tenantId: other } },
      { ...command, sourceProduct: { name: 'Vrut' } },
      { ...command, evidenceRefs: [] },
      { ...command, targetLifecycle: 'RETIRED' },
    ]) {
      expect(yield* Effect.isSuccess(decode(wrong))).toBe(false);
    }
  }),
);

it('is run by the workload of the readiness steps under a permission no step grants', () => {
  const { descriptor } = completeSourceProductsBulkAction;
  const { descriptor: steps } = prepareSourceProductsBulkAction;
  expect(descriptor.accessWorkload?.workloads).toEqual(steps.accessWorkload?.workloads);
  expect(descriptor.accessDeclaration?.key).not.toBe(steps.accessDeclaration?.key);
  expect(descriptor.accessDeclaration?.risk).toBe('sensitive');
  expect(descriptor.accessDeclaration?.placement).toEqual({ group: 'product', level: 'manage' });
  expect(descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
  expect(descriptor.legalEntityScope).toBe('forbidden');
  expect(descriptor.idempotency).toBe('required');
  expect(Object.keys(descriptor.domainEvents).toSorted()).toEqual(Object.keys(steps.domainEvents).toSorted());
});

it.layer(UnrecordedStaffWritersLive)((suite) => {
  suite.effect('gives every draft of the set the id of its own item, and answers under it', () =>
    Effect.gen(function* ownIds() {
      const items = yield* itemsOf('effect-1', 'effect-2');
      const asked: string[] = [];
      const readiness: SourceProductReadiness = Object.create(null);
      const completeUntouched: SourceProductReadinessPersistence['completeUntouched'] = (set) =>
        Effect.sync(() => {
          asked.push(...idsOf(set));
          return new Map([['effect-2', readiness]]);
        });
      const completed = yield* completeUntouchedDrafts(callId, items, completeUntouched).pipe(
        Effect.provideService(CatalogItemSavepoints, { attemptEach: inOneTransaction }),
      );
      const ids = ['effect-1', 'effect-2'].map((key) => bulkOwnerActionItemInvocationId(callId, key));
      expect(asked).toEqual(ids);
      // The first was no untouched draft: it is decided by itself.
      expect([...completed.keys()]).toEqual([ids[1]]);
    }),
  );

  suite.effect('leaves every item to itself when the set fails, and logs no statement', () =>
    Effect.gen(function* setFails() {
      const logged: string[] = [];
      const logger = Logger.make(({ fiber, message }) => {
        logged.push(JSON.stringify([message, fiber.getRef(References.CurrentLogAnnotations)]));
      });
      const failure = Object.defineProperty(
        new CatalogPersistenceUnavailable({ code: 'catalog_persistence_unavailable', reason: 'Not reachable' }),
        'cause',
        { value: Object.assign(new Error('insert failed, params: SECRET-NAME'), { code: '23505' }) },
      );
      const completed = yield* completeUntouchedDrafts(callId, yield* itemsOf('effect-1'), () =>
        Effect.fail(failure),
      ).pipe(
        Effect.provideService(CatalogItemSavepoints, { attemptEach: inOneTransaction }),
        Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      );
      expect(completed.size).toBe(0);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain('23505');
      expect(logged[0]).not.toContain('SECRET-NAME');
    }),
  );
});

it.effect('holds back what a step states until the whole Product is done', () =>
  Effect.gen(function* holdsBack() {
    const services = { answer: 42 };
    const context = stepContext(
      { actionInvocationId: callId, compositionRevision: 'a'.repeat(64), scope: ledgerScope },
      services,
    );
    expect(context.actionInvocationId).toBe(callId);
    expect(context.scope).toBe(ledgerScope);
    expect(context.services).toBe(services);
    const event = yield* context.addDomainEvent({
      eventType: 'commerce.catalog.product-updated.v1',
      payloadJson: {},
      producerModuleKey: 'commerce.catalog',
      subjectModuleKey: 'commerce.catalog',
      subjectResourceId: command.productRef.resourceId,
      subjectResourceType: 'commerce.catalog.product',
    });
    // Core knows no such reference, so a step's event can only ever be lost here and never published.
    expect(Object.getOwnPropertySymbols(event)).toEqual([]);
  }),
);
