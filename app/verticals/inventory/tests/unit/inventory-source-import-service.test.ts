import { NodeCrypto } from '@effect/platform-node';
import { Effect, Option, Redacted, Ref, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { RegisteredGatewayWorkloadSchema } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { DataAccessEventInput } from '@app/core-runtime';
import { getActionOwnerPermissionTargetResolver } from '../../../../packages/core-runtime/src/actions/definition.ts';

import {
  InventorySourceImportActionInvocationIdSchema,
  InventorySourceImportUnavailable,
} from '../../shared/domain/inventory-source-import-outcome.ts';
import type {
  InventorySourceImportLedgerEntry,
  InventorySourceImportLedgerPersistence,
} from '../../shared/domain/inventory-source-import-outcome.ts';
import {
  InventorySourceAssertionRejected,
  InventorySourceAssertionProposalSchema,
  InventorySourceAssertionSchema,
} from '../../shared/domain/inventory-source-assertion.ts';
import { InventoryBackendConfigurationSchema } from '../../shared/domain/inventory-backend-configuration.ts';
import { StockPositionOnHandEvidenceSchema } from '../../shared/domain/stock-position.ts';
import type { StockPositionOnHandEvidence } from '../../shared/domain/stock-position.ts';
import {
  handleImportSourceAssertion,
  importSourceAssertionAction,
} from '../../src/actions/import-source-assertion.action.ts';
import { makeInventorySourceImportService as makeImportService } from '../../src/services/inventory-source-import.service.ts';
import type { InventorySourceImportServiceDependencies } from '../../src/services/inventory-source-import.service.ts';

const makeInventorySourceImportService = (
  dependencies: Omit<InventorySourceImportServiceDependencies, 'readPositionOnHand'>,
) => makeImportService({ ...dependencies, readPositionOnHand: () => Effect.succeed('UNKNOWN') });

const compositionRevision = 'a'.repeat(64);

const tenantId = '11111111-1111-4111-8111-111111111111';
const positionId = '22222222-2222-4222-8222-222222222222';
const itemId = '33333333-3333-4333-8333-333333333333';
const locationId = '44444444-4444-4444-8444-444444444444';
const unitId = '55555555-5555-4555-8555-555555555555';
const itemCorrelationId = '66666666-6666-4666-8666-666666666666';
const locationCorrelationId = '77777777-7777-4777-8777-777777777777';
const customerConfigurationId = 'customer-configuration:primary';
const unitRef = {
  moduleId: 'commerce.catalog' as const,
  resourceId: unitId,
  resourceType: 'commerce.catalog.product-unit' as const,
  tenantId,
};
const positionRef = {
  moduleId: 'commerce.inventory' as const,
  resourceId: positionId,
  resourceType: 'commerce.inventory.stock-position' as const,
  tenantId,
};
const configuration = Schema.decodeUnknownSync(InventoryBackendConfigurationSchema)({
  configurationId: '88888888-8888-4888-8888-888888888888',
  customerConfigurationId,
  revision: 1,
  selectedAt: '2026-09-24T09:00:00.000Z',
  selection: {
    backend: 'external_business_system',
    backendId: 'erp-a',
    exactReservationCapability: 'SUPPORTED',
    stockCorrectionCapability: 'UNSUPPORTED',
  },
  tenantId,
});

const ownerConfigurationRef = {
  moduleId: 'commerce.inventory' as const,
  resourceId: configuration.configurationId,
  resourceType: 'commerce.inventory.inventory-backend-configuration' as const,
  tenantId,
};
const neverStated = Schema.decodeUnknownSync(StockPositionOnHandEvidenceSchema)({
  _tag: 'UNKNOWN',
  meaning: 'ON_HAND',
  ownerConfigurationRef,
  unitRef,
});
const uuidFor = (value: number) => `99999999-9999-4999-8999-${String(value).padStart(12, '0')}`;
const decodeProposal = Schema.decodeUnknownSync(InventorySourceAssertionProposalSchema, { onExcessProperty: 'error' });
const proposal = (revision: number, input?: Partial<typeof InventorySourceAssertionProposalSchema.Encoded>) =>
  decodeProposal({
    assertionId: uuidFor(revision),
    businessObservedAt: `2026-09-24T10:${String(revision % 60).padStart(2, '0')}:00.000Z`,
    coverage: [],
    customerConfigurationId,
    factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
    issuer: { backendId: 'erp-a', backendKind: 'external_business_system' },
    itemExternalKey: {
      customerConfigurationId,
      externalScope: 'warehouse:prague',
      externalValue: 'ITEM-123',
      identifierKind: 'ITEM',
      issuer: { backendId: 'erp-a', backendKind: 'external_business_system' },
      namespace: 'inventory',
      tenantId,
    },
    locationExternalKey: {
      customerConfigurationId,
      externalScope: 'warehouse:prague',
      externalValue: 'LOC-123',
      identifierKind: 'LOCATION',
      issuer: { backendId: 'erp-a', backendKind: 'external_business_system' },
      namespace: 'inventory',
      tenantId,
    },
    orderingEvidence: { _tag: 'SOURCE_REVISION', revision: String(revision) },
    ownerEvidenceRef: `erp-a:snapshot:${revision}`,
    positionRef,
    quantity: { amount: String(revision), unitRef },
    receivedAt: '2026-09-24T12:00:00.000Z',
    sourceReference: `erp-a:warehouse:prague:snapshot:${revision}`,
    ...input,
  });

const assertionFor = (candidate: ReturnType<typeof proposal>) =>
  Schema.decodeUnknownSync(InventorySourceAssertionSchema)({
    ...candidate,
    authorityConfiguration: configuration,
    issuerAuthority: 'SELECTED_BACKEND',
    itemCorrelationRef: {
      moduleId: 'commerce.inventory',
      resourceId: itemCorrelationId,
      resourceType: 'commerce.inventory.external-stock-correlation',
      tenantId,
    },
    locationCorrelationRef: {
      moduleId: 'commerce.inventory',
      resourceId: locationCorrelationId,
      resourceType: 'commerce.inventory.external-stock-correlation',
      tenantId,
    },
    stockItemRef: {
      moduleId: 'commerce.inventory',
      resourceId: itemId,
      resourceType: 'commerce.inventory.stock-item',
      tenantId,
    },
    stockLocationRef: {
      moduleId: 'commerce.inventory',
      resourceId: locationId,
      resourceType: 'commerce.inventory.stock-location',
      tenantId,
    },
  });

/* oxlint-disable sonarjs/no-nested-functions -- In-memory owner port keeps service behavior observable at its public seam; expires: 2027-03-31. */
const makeLedger = (seed: readonly InventorySourceImportLedgerEntry[] = []) =>
  Effect.gen(function* makeMemoryLedger() {
    const entries = yield* Ref.make(seed);
    const ledger: InventorySourceImportLedgerPersistence = {
      append: (entry) => Ref.update(entries, (current) => [...current, entry]).pipe(Effect.as(entry)),
      findByInvocationItem: (actionInvocationId, itemIndex) =>
        Ref.get(entries).pipe(
          Effect.map((current) =>
            Option.fromNullishOr(
              current.find((entry) => entry.actionInvocationId === actionInvocationId && entry.itemIndex === itemIndex),
            ),
          ),
        ),
      findPersistedSourceHistory: () =>
        Ref.get(entries).pipe(
          Effect.map((current) => current.filter((entry) => entry.outcome.status === 'INDETERMINATE')),
        ),
      lockAndReadSettledHistory: () =>
        Ref.get(entries).pipe(
          Effect.map((current) =>
            current.filter(
              ({ outcome }) =>
                outcome.status === 'ACCEPTED' ||
                (outcome.status === 'DUPLICATE' && outcome.reason === 'UNCHANGED_QUANTITY'),
            ),
          ),
        ),
      readUnresolvedHistory: () =>
        Ref.get(entries).pipe(
          Effect.map((current) => current.filter((entry) => entry.outcome.status === 'INDETERMINATE')),
        ),
    };
    return { entries, ledger };
  });
/* oxlint-enable sonarjs/no-nested-functions */

const determinate = (candidate: ReturnType<typeof proposal>) => ({
  _tag: 'DETERMINATE' as const,
  assertion: assertionFor(candidate),
  postEffectOnHand: candidate.quantity,
  reconciliationRequired: false as const,
});

const actionId = Schema.decodeSync(InventorySourceImportActionInvocationIdSchema)(
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
);
const actionIdFor = (value: number) => Schema.decodeSync(InventorySourceImportActionInvocationIdSchema)(uuidFor(value));

describe('Inventory source import service', () => {
  it('declares the scope-wide import capability instead of a per-Position target', () => {
    // O67-Q2: the batch import is the Action's own capability in the Tenant context. The exact
    // Position identity stays a payload invariant the handler enforces for every item.
    const first = proposal(1);
    expect(importSourceAssertionAction.descriptor.accessDeclaration).toMatchObject({
      key: 'commerce.inventory.source-assertion.import',
      kind: 'action',
      selectors: [],
    });
    expect(getActionOwnerPermissionTargetResolver(importSourceAssertionAction)).toBeUndefined();
    expect(first.positionRef.tenantId).toBe(tenantId);
  });

  it('rejects mixed Position targets before entering the Action lifecycle', () => {
    const first = proposal(1);
    const second = proposal(2, {
      positionRef: { ...first.positionRef, resourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3' },
    });

    expect(() =>
      Schema.decodeUnknownSync(importSourceAssertionAction.descriptor.payloadSchema)({
        authorizationTargetRef: first.positionRef,
        items: [first, second],
      }),
    ).toThrow();
  });

  it('validates replacement cardinality without treating evidence text as caller provenance', () => {
    const replacement = proposal(21, { sourceReference: 'ontos-staff:edit' });
    const decode = Schema.decodeUnknownSync(importSourceAssertionAction.descriptor.payloadSchema);
    expect(decode({ authorizationTargetRef: positionRef, items: [replacement] }).items).toEqual([replacement]);
    expect(() =>
      decode({
        authorizationTargetRef: positionRef,
        expectedCurrentAssertionId: proposal(20).assertionId,
        items: [replacement, proposal(22)],
      }),
    ).toThrow();
  });

  it.effect('checks the exact base under the Position lock even if the replacement has newer ordering evidence', () =>
    Effect.gen(function* fencedEdit() {
      const first = proposal(11);
      const intervening = proposal(20);
      const replacement = proposal(21, { quantity: { amount: '13.5', unitRef } });
      const { ledger } = yield* makeLedger();
      const evaluated: string[] = [];
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeedSome(configuration) },
        evaluator: {
          evaluate: ({ proposal: candidate }) => {
            evaluated.push(candidate.quantity.amount);
            return Effect.succeed(determinate(candidate));
          },
        },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });
      const submit = (candidate: typeof first, invocation: number, expected?: typeof first.assertionId) => {
        const payload = { authorizationTargetRef: candidate.positionRef, items: [candidate] };
        if (expected !== undefined) {
          Object.assign(payload, { expectedCurrentAssertionId: expected });
        }
        return service.importBatch({ actionInvocationId: actionIdFor(invocation), payload });
      };
      yield* submit(first, 1);
      yield* submit(intervening, 2);
      expect((yield* submit(replacement, 3, first.assertionId)).items).toMatchObject([{ status: 'STALE' }]);
      const recalculated = proposal(22, { quantity: { amount: '22.5', unitRef } });
      expect((yield* submit(recalculated, 4, intervening.assertionId)).items).toMatchObject([
        { postEffectOnHand: { amount: '22.5' }, status: 'ACCEPTED' },
      ]);
      expect(evaluated).toEqual(['11', '20', '22.5']);
    }),
  );

  it.effect('does not append a staff replacement when a conflict leaves its exact base accepted', () =>
    Effect.gen(function* conflictedEdit() {
      const first = proposal(1);
      const replacement = proposal(2);
      const { entries, ledger } = yield* makeLedger([
        {
          actionInvocationId: actionIdFor(1),
          itemIndex: 0,
          outcome: { assertionId: first.assertionId, postEffectOnHand: first.quantity, status: 'ACCEPTED' },
          proposal: first,
        },
      ]);
      const operations: string[] = [];
      const service = makeImportService({
        configurations: { findCurrent: () => Effect.succeedSome(configuration) },
        evaluator: { evaluate: () => Effect.die(new Error('must not evaluate a conflicted edit')) },
        finalizeOutcome: () => Effect.die(new Error('must not change the source conflict')),
        ledger: {
          ...ledger,
          lockAndReadSettledHistory: (candidate) =>
            ledger
              .lockAndReadSettledHistory(candidate)
              .pipe(Effect.tap(() => Effect.sync(() => operations.push('lock')))),
        },
        overwriteOnHand: () => Effect.die('Conflicted edit must not overwrite stock'),
        readOnHand: () => Effect.die('Conflicted edit must stop before quantity comparison'),
        readPositionOnHand: (ref) =>
          Effect.sync(() => {
            expect(ref).toEqual(positionRef);
            operations.push('read');
            return 'INDETERMINATE';
          }),
      });
      const request = {
        actionInvocationId: actionIdFor(2),
        payload: {
          authorizationTargetRef: positionRef,
          expectedCurrentAssertionId: first.assertionId,
          items: [replacement],
        },
      };
      const result = yield* service.importBatch(request);
      expect(result.items).toMatchObject([{ reason: expect.stringContaining('indeterminate'), status: 'STALE' }]);
      expect(yield* service.importBatch(request)).toEqual(result);
      expect(operations).toEqual(['lock', 'read']);
      expect((yield* Ref.get(entries)).map(({ outcome }) => outcome.status)).toEqual(['ACCEPTED', 'STALE']);
    }),
  );

  it('exposes one idempotent tenant Action whose typed result preserves per-item cardinality', () => {
    expect(importSourceAssertionAction.descriptor).toMatchObject({
      actionKey: 'commerce.inventory.import-source-assertion',
      entrypoint: {
        authorization: { kind: 'protected' },
        scope: 'tenant',
      },
      idempotency: 'required',
      legalEntityScope: 'optional',
    });
    const candidate = proposal(1);
    const payload = Schema.decodeUnknownSync(importSourceAssertionAction.descriptor.payloadSchema)({
      authorizationTargetRef: candidate.positionRef,
      items: [candidate],
    });
    const result = Schema.decodeUnknownSync(importSourceAssertionAction.descriptor.resultSchema)({
      items: [{ assertionId: candidate.assertionId, postEffectOnHand: candidate.quantity, status: 'ACCEPTED' }],
      summary: {
        accepted: 1,
        allItemsDeterminate: true,
        duplicates: 0,
        indeterminate: 0,
        rejected: 0,
        stale: 0,
      },
    });

    expect(result.items).toHaveLength(payload.items.length);
  });

  it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) =>
    suite.effect(
      'records one bounded Data Access event per unique Position after a successful mixed/replay result',
      () =>
        Effect.gen(function* actionDataAccess() {
          const first = proposal(1);
          const retry = proposal(2);
          const accesses: DataAccessEventInput[] = [];
          const expected = {
            items: [
              { assertionId: first.assertionId, postEffectOnHand: first.quantity, status: 'ACCEPTED' as const },
              {
                assertionId: retry.assertionId,
                duplicateOfAssertionId: first.assertionId,
                reason: 'already accepted',
                status: 'DUPLICATE' as const,
              },
            ],
            summary: {
              accepted: 1,
              allItemsDeterminate: true,
              duplicates: 1,
              indeterminate: 0,
              rejected: 0,
              stale: 0,
            },
          };
          const context: Parameters<typeof handleImportSourceAssertion>[1] = {
            actionInvocationId: actionId,
            addDomainEvent: () => Effect.die(new Error('unexpected domain event')),
            addOutboxMessage: () => Effect.die(new Error('unexpected outbox message')),
            compositionRevision,
            recordAuditEvidence: () => Effect.die(new Error('unexpected audit evidence')),
            recordDataAccess: (access) =>
              Effect.sync(() => {
                accesses.push(access);
              }),
            scope: trustVerifiedGatewayPrincipalContext(
              {
                authBindingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
                authContextRef: 'test:inventory-source-import-handler',
                authMethod: 'session',
                correlationId: 'inventory-source-import-handler',
                principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
                tenantId,
              },
              compositionRevision,
            ),
            services: { importBatch: () => Effect.succeed(expected) },
          };
          const command = { authorizationTargetRef: first.positionRef, items: [first, retry] };
          const workload = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
            admissionInvocationId: uuidFor(101),
            bindingIncarnation: uuidFor(102),
            declarationKey: 'commerce.inventory.source-assertion.import',
            entrypointKey: 'commerce.inventory.import-source-assertion',
            jobKey: 'integration.symmy.execute-symmy-job',
            legalEntityScope: 'optional',
            originalOwnerBindingIncarnation: uuidFor(103),
            originalPrincipalId: uuidFor(104),
            originalWorkloadBindingIncarnation: uuidFor(105),
            originalWorkloadKey: 'integration.symmy.source-ingress',
            runReference: uuidFor(106),
            schemaVersion: '1',
            sourceAppId: 'symmy-integration',
            sourceBuildMarker: 'test-build',
            sourceMode: 'admission',
            workloadKey: 'commerce.inventory.source-write',
          });
          const machine = {
            authContextRef: `job:${workload.jobKey}:run:${workload.runReference}`,
            authMethod: 'system' as const,
            correlationId: context.scope.correlationId,
            principalId: uuidFor(107),
            tenantId,
          };
          const redeemed = { assertion: Redacted.make('fixture-signed-assertion'), audience: 'inventory' };
          const exactScope = trustVerifiedGatewayPrincipalContext(
            machine,
            compositionRevision,
            redeemed,
            undefined,
            workload,
          );
          const wrongAudience = trustVerifiedGatewayPrincipalContext(
            machine,
            compositionRevision,
            { ...redeemed, audience: 'catalog' },
            undefined,
            workload,
          );
          const fakeWorkload = { ...exactScope, workload };
          const moduleApiKey = trustVerifiedGatewayPrincipalContext(
            { ...context.scope, authMethod: 'api_key' },
            compositionRevision,
            redeemed,
            { appId: 'symmy-integration', buildMarker: 'test-build', principalId: uuidFor(108) },
          );
          for (const scope of [context.scope, fakeWorkload, moduleApiKey, wrongAudience]) {
            expect(yield* handleImportSourceAssertion(command, { ...context, scope }).pipe(Effect.flip)).toMatchObject({
              code: 'inventory_source_import_request_rejected',
            });
          }
          expect(accesses).toEqual([]);
          const result = yield* handleImportSourceAssertion(command, { ...context, scope: exactScope });

          expect(result).toEqual(expected);
          expect(accesses).toEqual([
            {
              accessKind: 'read',
              queryHash: `inventory-source-import:${positionId}`,
              resultCount: 2,
              servingModuleKey: 'commerce.inventory',
              targetModuleKey: 'commerce.inventory',
              targetResourceId: positionId,
              targetResourceType: 'commerce.inventory.stock-position',
            },
          ]);
        }),
    ),
  );

  it.effect('keeps an older late delivery stale without evaluating or applying it again', () =>
    Effect.gen(function* staleDelivery() {
      const newer = proposal(2);
      const { ledger } = yield* makeLedger(
        [
          {
            actionInvocationId: actionId,
            itemIndex: 0,
            outcome: { ...determinate(newer), status: 'ACCEPTED' },
            proposal: newer,
          },
        ].map((entry) => ({
          ...entry,
          outcome: {
            assertionId: entry.proposal.assertionId,
            postEffectOnHand: entry.proposal.quantity,
            status: 'ACCEPTED' as const,
          },
        })),
      );
      let evaluations = 0;
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeed(Option.some(configuration)) },
        evaluator: {
          evaluate: (input) =>
            Effect.sync(() => {
              evaluations += 1;
              return determinate(input.proposal);
            }),
        },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });

      const result = yield* service.importBatch({
        actionInvocationId: actionIdFor(500),
        payload: { authorizationTargetRef: positionRef, items: [proposal(1)] },
      });

      expect(result.items).toMatchObject([{ status: 'STALE' }]);
      expect(evaluations).toBe(0);
    }),
  );

  it.effect('keeps changed material at the same source revision indeterminate and leaves Current untouched', () =>
    Effect.gen(function* integrityConflict() {
      const accepted = proposal(2);
      const { ledger } = yield* makeLedger([
        {
          actionInvocationId: actionId,
          itemIndex: 0,
          outcome: { assertionId: accepted.assertionId, postEffectOnHand: accepted.quantity, status: 'ACCEPTED' },
          proposal: accepted,
        },
      ]);
      let evaluations = 0;
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeed(Option.some(configuration)) },
        evaluator: {
          evaluate: () =>
            Effect.sync(() => {
              evaluations += 1;
              return determinate(accepted);
            }),
        },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });
      const changed = proposal(2, { assertionId: uuidFor(202), quantity: { amount: '12', unitRef } });

      const result = yield* service.importBatch({
        actionInvocationId: actionIdFor(501),
        payload: { authorizationTargetRef: positionRef, items: [changed] },
      });

      expect(result.items).toMatchObject([{ reconciliationRequired: true, status: 'INDETERMINATE' }]);
      expect(evaluations).toBe(0);
    }),
  );

  it.effect('writes nothing when a skippable row repeats the quantity the source observation holds', () =>
    Effect.gen(function* unchangedQuantity() {
      const { entries, ledger } = yield* makeLedger();
      let evaluations = 0;
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeed(Option.some(configuration)) },
        evaluator: {
          evaluate: (input) =>
            Effect.sync(() => {
              evaluations += 1;
              return determinate(input.proposal);
            }),
        },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });
      const send = (invocation: number, revision: number, amount: string, skipUnchangedQuantity: boolean) =>
        service.importBatch({
          actionInvocationId: actionIdFor(invocation),
          payload: {
            authorizationTargetRef: positionRef,
            items: [proposal(revision, { quantity: { amount, unitRef } })],
            skipUnchangedQuantity,
          },
        });

      expect((yield* send(600, 1, '5', true)).items).toMatchObject([{ status: 'ACCEPTED' }]);
      expect((yield* send(601, 2, '5', true)).items).toMatchObject([
        { duplicateOfAssertionId: uuidFor(1), reason: 'UNCHANGED_QUANTITY', status: 'DUPLICATE' },
      ]);
      expect(evaluations).toBe(1);
      expect((yield* send(602, 3, '7', true)).items).toMatchObject([{ status: 'ACCEPTED' }]);
      // The comparison is with the newest accepted observation, not with any earlier one.
      expect((yield* send(603, 4, '5', true)).items).toMatchObject([{ status: 'ACCEPTED' }]);
      // A row that states its own observation time is a new observation even at an unchanged quantity.
      expect((yield* send(604, 5, '5', false)).items).toMatchObject([{ status: 'ACCEPTED' }]);
      expect(evaluations).toBe(4);
      expect((yield* Ref.get(entries)).filter(({ outcome }) => outcome.status === 'ACCEPTED')).toHaveLength(4);
    }),
  );

  it.effect('refuses a late observation older than one it skipped as unchanged', () =>
    Effect.gen(function* lateAfterUnchanged() {
      const { entries, ledger } = yield* makeLedger();
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeed(Option.some(configuration)) },
        evaluator: { evaluate: (input) => Effect.succeed(determinate(input.proposal)) },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });
      const send = (invocation: number, revision: number, amount: string) =>
        service
          .importBatch({
            actionInvocationId: actionIdFor(invocation),
            payload: {
              authorizationTargetRef: positionRef,
              items: [proposal(revision, { quantity: { amount, unitRef } })],
              skipUnchangedQuantity: true,
            },
          })
          .pipe(Effect.map(({ items: [item] }) => item));

      expect(yield* send(630, 10, '5')).toMatchObject({ status: 'ACCEPTED' });
      expect(yield* send(631, 12, '5')).toMatchObject({ reason: 'UNCHANGED_QUANTITY', status: 'DUPLICATE' });
      expect(yield* send(632, 11, '9')).toMatchObject({ currentAssertionId: uuidFor(10), status: 'STALE' });
      // The skipped observation sent again is skipped again, and one that contradicts it is left to reconcile.
      expect(yield* send(633, 12, '5')).toMatchObject({ reason: 'UNCHANGED_QUANTITY', status: 'DUPLICATE' });
      expect(yield* send(634, 12, '9')).toMatchObject({ reconciliationRequired: true, status: 'INDETERMINATE' });
      expect(yield* send(635, 13, '9')).toMatchObject({ status: 'ACCEPTED' });
      expect((yield* Ref.get(entries)).filter(({ outcome }) => outcome.status === 'ACCEPTED')).toHaveLength(2);
    }),
  );

  it.effect('writes an unchanged quantity when a newer observation of the source was left unresolved', () =>
    Effect.gen(function* unresolvedSinceAccepted() {
      const accepted = proposal(1, { quantity: { amount: '5', unitRef } });
      const unresolved = proposal(2, { quantity: { amount: '7', unitRef } });
      const { ledger } = yield* makeLedger([
        {
          actionInvocationId: actionId,
          itemIndex: 0,
          outcome: { assertionId: accepted.assertionId, postEffectOnHand: accepted.quantity, status: 'ACCEPTED' },
          proposal: accepted,
        },
        {
          actionInvocationId: actionIdFor(610),
          itemIndex: 0,
          outcome: {
            assertionId: unresolved.assertionId,
            reason: 'MATERIAL_EFFECT_COVERAGE_MISSING',
            reconciliationRequired: true,
            status: 'INDETERMINATE',
          },
          proposal: unresolved,
        },
      ]);
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeed(Option.some(configuration)) },
        evaluator: { evaluate: (input) => Effect.succeed(determinate(input.proposal)) },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });

      const result = yield* service.importBatch({
        actionInvocationId: actionIdFor(611),
        payload: {
          authorizationTargetRef: positionRef,
          items: [proposal(3, { quantity: { amount: '5', unitRef } })],
          skipUnchangedQuantity: true,
        },
      });

      expect(result.items).toMatchObject([{ status: 'ACCEPTED' }]);
    }),
  );

  it.effect('writes a repeated quantity again when the Position holds other evidence on hand', () =>
    Effect.gen(function* correctedSinceAccepted() {
      const { ledger } = yield* makeLedger();
      const onHand = yield* Ref.make<StockPositionOnHandEvidence>(neverStated);
      const overwritten: string[] = [];
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeed(Option.some(configuration)) },
        evaluator: { evaluate: (input) => Effect.succeed(determinate(input.proposal)) },
        ledger,
        overwriteOnHand: ({ assertionId }) =>
          Effect.sync(() => {
            overwritten.push(assertionId);
          }),
        readOnHand: () => Ref.get(onHand).pipe(Effect.asSome),
      });
      const send = (invocation: number, revision: number) =>
        service.importBatch({
          actionInvocationId: actionIdFor(invocation),
          payload: {
            authorizationTargetRef: positionRef,
            items: [proposal(revision, { quantity: { amount: '10', unitRef } })],
            skipUnchangedQuantity: true,
          },
        });
      const holds = (evidenceRef: string, amount: string) =>
        Ref.set(
          onHand,
          Schema.decodeUnknownSync(StockPositionOnHandEvidenceSchema)({
            _tag: 'CURRENT',
            evidenceRef,
            meaning: 'ON_HAND',
            observedAt: '2026-09-24T12:00:00.000Z',
            ownerConfigurationRef,
            quantity: { amount, unitRef },
          }),
        );

      expect((yield* send(620, 1)).items[0]?.status).toBe('ACCEPTED');
      yield* holds(proposal(1).ownerEvidenceRef, '10');
      expect((yield* send(621, 2)).items[0]?.status).toBe('DUPLICATE');
      // A correction set another figure from other evidence.
      yield* holds('correction-evidence', '7');
      expect((yield* send(622, 3)).items[0]?.status).toBe('ACCEPTED');
      // Every send that states the current figure asks for the Position to hold it, the corrected one included.
      expect(overwritten).toEqual([proposal(1), proposal(2), proposal(3)].map(({ assertionId }) => assertionId));
    }),
  );

  it.effect('returns one ordered outcome per item and accepts valid items beside semantic failures', () =>
    Effect.gen(function* partialBatch() {
      const { entries, ledger } = yield* makeLedger();
      const items = Array.from({ length: 100 }, (_, index) => proposal(index + 1));
      const rejectedId = items[98]?.assertionId;
      const indeterminateId = items[99]?.assertionId;
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeed(Option.some(configuration)) },
        evaluator: {
          evaluate: ({ proposal: candidate }) => {
            if (candidate.assertionId === rejectedId) {
              return Effect.fail(
                new InventorySourceAssertionRejected({
                  assertionId: candidate.assertionId,
                  code: 'inventory_source_assertion_rejected',
                  reason: 'POSITION_SCOPE_MISMATCH',
                }),
              );
            }
            if (candidate.assertionId === indeterminateId) {
              return Effect.succeed({
                _tag: 'INDETERMINATE' as const,
                assertion: assertionFor(candidate),
                materialEffectIds: [],
                postEffectOnHand: null,
                reason: 'MATERIAL_EFFECT_COVERAGE_UNKNOWN' as const,
                reconciliationRequired: true as const,
              });
            }
            return Effect.succeed(determinate(candidate));
          },
        },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });

      const result = yield* service.importBatch({
        actionInvocationId: actionIdFor(502),
        payload: { authorizationTargetRef: positionRef, items },
      });

      expect(result.items).toHaveLength(100);
      expect(result.items.slice(0, 98).every(({ status }) => status === 'ACCEPTED')).toBe(true);
      expect(result.items.slice(98).map(({ status }) => status)).toEqual(['REJECTED', 'INDETERMINATE']);
      expect(result.summary).toEqual({
        accepted: 98,
        allItemsDeterminate: false,
        duplicates: 0,
        indeterminate: 1,
        rejected: 1,
        stale: 0,
      });
      expect(yield* Ref.get(entries)).toHaveLength(100);
    }),
  );

  it.effect('treats a retry under a new Action invocation as a duplicate without a second evaluation', () =>
    Effect.gen(function* exactRetry() {
      const { ledger } = yield* makeLedger();
      let evaluations = 0;
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeed(Option.some(configuration)) },
        evaluator: {
          evaluate: ({ proposal: candidate }) =>
            Effect.sync(() => {
              evaluations += 1;
              return determinate(candidate);
            }),
        },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });
      const candidate = proposal(1);

      const first = yield* service.importBatch({
        actionInvocationId: actionIdFor(601),
        payload: { authorizationTargetRef: positionRef, items: [candidate] },
      });
      const retry = yield* service.importBatch({
        actionInvocationId: actionIdFor(602),
        payload: { authorizationTargetRef: positionRef, items: [candidate] },
      });

      expect(first.items).toMatchObject([{ status: 'ACCEPTED' }]);
      expect(retry.items).toMatchObject([{ duplicateOfAssertionId: candidate.assertionId, status: 'DUPLICATE' }]);
      expect(evaluations).toBe(1);
    }),
  );

  it.effect(
    'reuses committed uncertain source evidence under a new invocation without reevaluation or finalization',
    () =>
      Effect.gen(function* uncertainRetry() {
        const candidate = proposal(1);
        const original = {
          assertionId: candidate.assertionId,
          reason: 'MATERIAL_EFFECT_COVERAGE_UNKNOWN',
          reconciliationRequired: true as const,
          status: 'INDETERMINATE' as const,
        };
        const { entries, ledger } = yield* makeLedger([
          { actionInvocationId: actionIdFor(801), itemIndex: 0, outcome: original, proposal: candidate },
        ]);
        const service = makeInventorySourceImportService({
          configurations: { findCurrent: () => Effect.die(new Error('retry must not reload authority')) },
          evaluator: { evaluate: () => Effect.die(new Error('retry must not reevaluate uncertainty')) },
          finalizeOutcome: () => Effect.die(new Error('retry must not manufacture new conflict evidence')),
          ledger,
          overwriteOnHand: () => Effect.void,
          readOnHand: () => Effect.succeedSome(neverStated),
        });
        const result = yield* service.importBatch({
          actionInvocationId: actionIdFor(802),
          payload: { authorizationTargetRef: positionRef, items: [candidate] },
        });
        expect(result.items).toEqual([original]);
        expect(result.summary.indeterminate).toBe(1);
        expect(yield* Ref.get(entries)).toHaveLength(2);
      }),
  );

  it.effect('rejects materially changed persisted uncertain identity before evaluation or SQL writes', () =>
    Effect.gen(function* uncertainIntegrityConflict() {
      const candidate = proposal(1);
      const { ledger } = yield* makeLedger([
        {
          actionInvocationId: actionIdFor(803),
          itemIndex: 0,
          outcome: {
            assertionId: candidate.assertionId,
            reason: 'MATERIAL_EFFECT_COVERAGE_UNKNOWN',
            reconciliationRequired: true,
            status: 'INDETERMINATE',
          },
          proposal: candidate,
        },
      ]);
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.die(new Error('conflict must not reload authority')) },
        evaluator: { evaluate: () => Effect.die(new Error('conflict must not attempt duplicate INSERT')) },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });
      const result = yield* service.importBatch({
        actionInvocationId: actionIdFor(804),
        payload: {
          authorizationTargetRef: positionRef,
          items: [proposal(1, { quantity: { amount: '999', unitRef } })],
        },
      });
      expect(result.items).toEqual([
        { assertionId: candidate.assertionId, reason: 'ASSERTION_ID_CONFLICT', status: 'REJECTED' },
      ]);
    }),
  );

  it.effect(
    'keeps a mixed new invocation atomic at the owner port and evaluates only genuinely new source evidence',
    () =>
      Effect.gen(function* mixedUncertainRetry() {
        const original = proposal(1);
        const next = proposal(2);
        const priorOutcome = {
          assertionId: original.assertionId,
          reason: 'MATERIAL_EFFECT_COVERAGE_UNKNOWN',
          reconciliationRequired: true as const,
          status: 'INDETERMINATE' as const,
        };
        const { entries, ledger } = yield* makeLedger([
          { actionInvocationId: actionIdFor(805), itemIndex: 0, outcome: priorOutcome, proposal: original },
        ]);
        const evaluated: string[] = [];
        const ordering: string[] = [];
        const service = makeInventorySourceImportService({
          configurations: { findCurrent: () => Effect.succeedSome(configuration) },
          evaluator: {
            evaluate: ({ proposal: candidate }) =>
              Effect.sync(() => {
                evaluated.push(candidate.assertionId);
                return determinate(candidate);
              }),
          },
          ledger: {
            ...ledger,
            findPersistedSourceHistory: (candidate) =>
              Effect.sync(() => {
                ordering.push('persisted');
              }).pipe(Effect.andThen(ledger.findPersistedSourceHistory(candidate))),
            lockAndReadSettledHistory: (candidate) =>
              Effect.sync(() => {
                ordering.push('locked');
              }).pipe(Effect.andThen(ledger.lockAndReadSettledHistory(candidate))),
          },
          overwriteOnHand: () => Effect.void,
          readOnHand: () => Effect.succeedSome(neverStated),
        });
        const result = yield* service.importBatch({
          actionInvocationId: actionIdFor(806),
          payload: { authorizationTargetRef: positionRef, items: [original, next] },
        });
        expect(result.items).toEqual([
          priorOutcome,
          { assertionId: next.assertionId, postEffectOnHand: next.quantity, status: 'ACCEPTED' },
        ]);
        expect(evaluated).toEqual([next.assertionId]);
        expect(ordering).toEqual(['locked', 'persisted', 'locked', 'persisted']);
        expect(yield* Ref.get(entries)).toHaveLength(3);
      }),
  );

  it.effect('preserves uncertain revision integrity even when the caller uses a different assertion ID', () =>
    Effect.gen(function* uncertainRevisionConflict() {
      const original = proposal(1);
      const changed = proposal(1, { assertionId: uuidFor(900), quantity: { amount: '99', unitRef } });
      const { ledger } = yield* makeLedger([
        {
          actionInvocationId: actionIdFor(807),
          itemIndex: 0,
          outcome: {
            assertionId: original.assertionId,
            reason: 'MATERIAL_EFFECT_COVERAGE_UNKNOWN',
            reconciliationRequired: true,
            status: 'INDETERMINATE',
          },
          proposal: original,
        },
      ]);
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.die(new Error('changed revision is not a new authority')) },
        evaluator: { evaluate: () => Effect.die(new Error('changed revision must not be inserted')) },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });
      const result = yield* service.importBatch({
        actionInvocationId: actionIdFor(808),
        payload: { authorizationTargetRef: positionRef, items: [changed] },
      });
      expect(result.items).toEqual([
        { assertionId: changed.assertionId, reason: 'ASSERTION_ID_CONFLICT', status: 'REJECTED' },
      ]);
    }),
  );

  it.effect('does not infer persisted immutable evidence from an unrelated uncertain stream', () =>
    Effect.gen(function* unrelatedUncertainStream() {
      const previous = proposal(1);
      const candidate = proposal(2, { positionRef: { ...positionRef, resourceId: uuidFor(901) } });
      const { ledger } = yield* makeLedger([
        {
          actionInvocationId: actionIdFor(809),
          itemIndex: 0,
          outcome: {
            assertionId: previous.assertionId,
            reason: 'MATERIAL_EFFECT_COVERAGE_UNKNOWN',
            reconciliationRequired: true,
            status: 'INDETERMINATE',
          },
          proposal: previous,
        },
      ]);
      let evaluations = 0;
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeedSome(configuration) },
        evaluator: {
          evaluate: ({ proposal: current }) =>
            Effect.sync(() => {
              evaluations += 1;
              return determinate(current);
            }),
        },
        ledger,
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });
      const result = yield* service.importBatch({
        actionInvocationId: actionIdFor(810),
        payload: { authorizationTargetRef: candidate.positionRef, items: [candidate] },
      });
      expect(result.items).toMatchObject([{ status: 'ACCEPTED' }]);
      expect(evaluations).toBe(1);
    }),
  );

  it.effect('fails the operation when durable ledger persistence is unavailable', () =>
    Effect.gen(function* persistenceFailure() {
      const failure = new InventorySourceImportUnavailable({
        code: 'inventory_source_import_unavailable',
        reason: 'Inventory Source Import persistence is temporarily unavailable',
        retryable: true,
      });
      const { ledger: base } = yield* makeLedger();
      const service = makeInventorySourceImportService({
        configurations: { findCurrent: () => Effect.succeed(Option.some(configuration)) },
        evaluator: { evaluate: ({ proposal: candidate }) => Effect.succeed(determinate(candidate)) },
        ledger: { ...base, append: () => Effect.fail(failure) },
        overwriteOnHand: () => Effect.void,
        readOnHand: () => Effect.succeedSome(neverStated),
      });

      const observed = yield* service
        .importBatch({
          actionInvocationId: actionIdFor(700),
          payload: { authorizationTargetRef: positionRef, items: [proposal(1)] },
        })
        .pipe(Effect.flip);

      expect(observed).toBe(failure);
    }),
  );
});
