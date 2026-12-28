import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Predicate } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';
import {
  ActiveApplicationCompositionService,
  ContextAccess,
  agentGrantRelationships,
  ReadRuntime,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { AgentGrantWritePolicy } from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { GatewayPrincipalVerifierConfiguration } from '@app/gateway-principal-verifier/server';
import type { ApplyCommandPayload } from '../../shared/actions/apply-command.ts';
import type { FinanceState, Invoice } from '../../shared/apis/records.ts';
import { applyCommandAction } from '../../src/actions/apply-command.action.ts';

import { transitionFinance } from '../../src/services/persistence.service.ts';
import type { FinanceValidators } from '../../src/services/persistence.service.ts';
import { FinanceReferenceValidators } from '../../src/services/reference-validation.ts';
import { financeBillingRegistration } from '../../vertical.registration.ts';
import { FinanceTaxRatesBaseline } from '../support/finance-tax-rates.ts';

const principal = {
  authBindingId: '10000000-0000-4000-8000-000000000001',
  authContextRef: 'api-key:finance-command-test',
  authMethod: 'api_key',
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId: '40000000-0000-4000-8000-000000000001',
} as const;
const counterpartyRef: Invoice['counterpartyRef'] = {
  moduleId: 'party.registry',
  resourceId: '50000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.counterparty',
  tenantId: principal.tenantId,
};
const payload: ApplyCommandPayload = {
  command: {
    _tag: 'CreateInvoiceDraft',
    counterpartyRef,
    currency: 'CZK',
    direction: 'INCOMING',
    documentNumber: 'NATIVE-EXECUTE-001',
    dueDate: '2026-11-07',
    issueDate: '2026-10-24',
    totalMinor: 420_000,
  },
  expectedRevision: 0,
};
const request = {
  payload,
  principal,
  registration: applyCommandAction,
  transport: { correlationId: 'finance-command-test', idempotencyKey: 'finance-command-once' },
};

// Only transaction-scoped owner services are bound below. The original reference preparation and
// the registered Action's canonical gate still run before its owner write.
const unused = () => Effect.die('Unexpected production-factory dependency');
const unusedProductionServices = Layer.mergeAll(
  unused().pipe(makeActiveApplicationCompositionService, Layer.succeed(ActiveApplicationCompositionService)),
  Layer.succeed(ContextAccess, {
    legalEntities: unused,
    modules: unused,
    resources: unused,
    tenants: unused,
  }),
  Layer.succeed(GatewayPrincipalVerifierConfiguration, { configuration: unused() }),
  Layer.succeed(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(new Request('https://ontos.test/actions')),
  ),
  Layer.succeed(ReadRuntime, { runRead: unused }),
  Layer.succeed(CoreSearchStaffWriters, { forTransaction: unused }),
  // Tests that reach reference preparation provide their own per-request validators.
  Layer.succeed(FinanceReferenceValidators, { forScope: unused }),
);
const profileActionGrants = (writePolicy: AgentGrantWritePolicy) =>
  agentGrantRelationships({
    actions: [applyCommandAction.descriptor],
    legalEntityId: principal.legalEntityId,
    legalEntityWriteRelations: new Map(),
    modules: [{ access: 'write', moduleId: 'finance.billing' }],
    principalId: principal.principalId,
    template: [],
    tenantId: principal.tenantId,
    writePolicy,
  }).filter((relationship) => relationship.resource?.objectType === 'action_grant');
it.layer(Layer.mergeAll(unusedProductionServices, NodeCrypto.layer, FinanceTaxRatesBaseline))(
  'Finance command authorization',
  (suite) => {
    suite.effect('executes an API-key principal through the real Action when native execute is allowed', () =>
      Effect.gen(function* apiKeyCommand() {
        const saved: FinanceState[] = [];
        const staffWrites: { readonly after: number; readonly before: number }[] = [];
        expect(profileActionGrants('direct').map(({ relation }) => relation)).toEqual(['role']);
        const transition = yield* transitionFinance(
          { financialPlanEntries: [], invoices: [] },
          payload.command,
          { legalEntityId: principal.legalEntityId, tenantId: principal.tenantId },
          { invoice: () => Effect.void },
          {
            attemptId: principal.authBindingId,
            now: DateTime.makeUnsafe('2026-11-02T00:00:00Z'),
            principalId: principal.principalId,
            resourceId: principal.authBindingId,
          },
        );
        const harness = yield* makeActionTestHarness({
          access: 'allowed',
          ownerRegistration: financeBillingRegistration,
          preparationReads: [
            {
              execute: ({ params, scope }) => {
                expect(scope).toEqual({ legalEntityId: principal.legalEntityId, tenantId: principal.tenantId });
                expect(params).toEqual([principal.tenantId, principal.legalEntityId, ['invoices'], null, null]);
                return Effect.succeed([{ revision: 0, state: { financialPlanEntries: [], invoices: [] } }]);
              },
              sql: 'select * from "finance_billing"."read_records"($1::uuid, $2::uuid, $3::text[], $4::text, $5::text)',
            },
          ],
          services: [
            bindActionTestServices(applyCommandAction, {
              currentRevision: unused,
              load: () =>
                Effect.succeed({
                  revision: 0,
                  state: { financialPlanEntries: [], invoices: [] },
                }),
              loadDocument: unused,
              prepared: {
                current: { revision: 0, state: { financialPlanEntries: [], invoices: [] } },
                payload,
                transition,
              },
              save: (state, { revision }) =>
                Effect.sync(() => {
                  saved.push(state);
                  return revision + 1;
                }),
              snapshot: unused,
              writeDocument: () => Effect.void,
              writeStaffEntries: (before, after) =>
                Effect.sync(() => {
                  staffWrites.push({ after: after.revision, before: before.revision });
                }),
            }),
          ],
        });

        let referenceChecks = 0;
        const validators: FinanceValidators = {
          invoice: (invoice) =>
            Effect.sync(() => {
              expect(invoice.counterpartyRef).toEqual(counterpartyRef);
              expect(harness.snapshot().transactionCount).toBe(1);
              expect(saved).toEqual([]);
              referenceChecks += 1;
            }),
        };
        const result = yield* harness.runtime.runAction(request).pipe(
          Effect.provideService(FinanceReferenceValidators, {
            forScope: (scope) =>
              Effect.sync(() => {
                expect(scope.legalEntityId).toBe(principal.legalEntityId);
                expect(scope.tenantId).toBe(principal.tenantId);
                return validators;
              }),
          }),
        );
        expect(result).toMatchObject({
          changed: true,
          invoice: { businessState: 'DRAFT', documentNumber: 'NATIVE-EXECUTE-001', totalMinor: 420_000 },
          revision: 1,
        });
        const snapshot = harness.snapshot();
        expect(saved).toHaveLength(1);
        expect(saved[0]?.invoices).toHaveLength(1);
        // The saved ledger reaches staff search in the Action's own transaction.
        expect(staffWrites).toEqual([{ after: 1, before: 0 }]);
        expect(applyCommandAction.descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
        expect(snapshot.invocations[0]?.principalId).toBe(principal.principalId);
        expect(snapshot.invocations[0]?.status).toBe('succeeded');
        expect(snapshot.transactionCount).toBe(2);
        expect(snapshot.preparationQueries).toHaveLength(1);
        expect(referenceChecks).toBeGreaterThan(0);
        expect(snapshot.committed).toHaveLength(1);
        expect(snapshot.stages).toContain('handler_executed');
      }),
    );

    for (const authMethod of ['api_key', 'session'] as const) {
      suite.effect(`native Action denial blocks an authenticated ${authMethod} principal before owner services`, () =>
        Effect.gen(function* nativeDenial() {
          const harness = yield* makeActionTestHarness({
            access: 'denied',
            ownerRegistration: financeBillingRegistration,
          });
          const failure = yield* harness.runtime
            .runAction({ ...request, principal: { ...principal, authMethod } })
            .pipe(Effect.flip);
          const snapshot = harness.snapshot();

          expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
          expect(snapshot.permissionDenials).toHaveLength(1);
          expect(snapshot.invocations[0]?.status).toBe('rejected');
          expect(snapshot.transactionCount).toBe(0);
          expect(snapshot.committed).toHaveLength(0);
          expect(snapshot.stages).not.toContain('handler_executed');
        }),
      );
    }

    suite.effect('a proposal-only approval profile cannot execute billing commands with an API key', () =>
      Effect.gen(function* approvalProfile() {
        // The actual profile materializer grants propose only, never execute. The harness scripts
        // the native execute denial; this unit test does not evaluate the SpiceDB schema itself.
        expect(profileActionGrants('approval').map(({ relation }) => relation)).toEqual(['proposer_role']);
        const harness = yield* makeActionTestHarness({
          access: 'denied',
          ownerRegistration: financeBillingRegistration,
        });
        const failure = yield* harness.runtime.runAction(request).pipe(Effect.flip);
        const snapshot = harness.snapshot();

        expect(Predicate.isTagged(failure, 'ActionPermissionDenied')).toBe(true);
        expect(snapshot.transactionCount).toBe(0);
        expect(snapshot.committed).toHaveLength(0);
        expect(snapshot.stages).not.toContain('handler_executed');
      }),
    );
  },
);
