import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import {
  ActiveApplicationCompositionService,
  OperationContextUnavailable,
  ReadRuntime,
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { ActionServicePreparationContext, OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { GatewayPrincipalVerifierConfiguration } from '@app/gateway-principal-verifier/server';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { HttpServerRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { ApplyCommandPayloadSchema, FinanceConflict } from '../../shared/actions/apply-command.ts';
import { prepareApplyCommandServices } from '../../src/actions/apply-command.action.ts';
import { ledgerRevisions } from '../../src/database/schema.ts';
import type { FinanceValidators } from '../../src/services/persistence.service.ts';
import { FinanceReferenceValidators } from '../../src/services/reference-validation.ts';
import { FinanceTaxRatesBaseline } from '../support/finance-tax-rates.ts';

const unused = () => Effect.die('Unexpected production reference transport');
const nativeBoundary = Layer.mergeAll(
  NodeCrypto.layer,
  unused().pipe(makeActiveApplicationCompositionService, Layer.succeed(ActiveApplicationCompositionService)),
  Layer.succeed(GatewayPrincipalVerifierConfiguration, { configuration: unused() }),
  Layer.succeed(
    HttpServerRequest.HttpServerRequest,
    HttpServerRequest.fromWeb(new Request('https://ontos.test/actions')),
  ),
  Layer.succeed(ReadRuntime, { runRead: unused }),
  FinanceTaxRatesBaseline,
);
const nativePreparation = Effect.scoped(
  Effect.gen(function* nativePreparation() {
    const crypto = yield* SecureRandom.SecureRandom;
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const reactivity = yield* Reactivity.make;
    const client = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) }).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
    );
    const database = yield* makeWithDefaults({ relations: defineRelations({ ledgerRevisions }) }).pipe(
      Effect.provideService(PgClient.PgClient, client),
    );
    const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: yield* crypto.uuidV4(),
      authContextRef: 'session:reference-preparation',
      authMethod: 'session',
      legalEntityId: yield* crypto.uuidV4(),
      principalId: yield* crypto.uuidV4(),
      tenantId: yield* crypto.uuidV4(),
    });
    const scope: OperationalScope = { ...principal, correlationId: 'reference-preparation' };
    const { legalEntityId } = scope;
    if (legalEntityId === undefined) {
      return yield* new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Fixture company missing',
      });
    }
    const resourceId = yield* crypto.uuidV4();
    let insideTransaction = false;
    let referenceChecks = 0;
    let snapshotCount = 0;
    const context: ActionServicePreparationContext = {
      actionInvocationId: resourceId,
      compositionRevision: 'reference-preparation-composition',
      scope,
      transaction: (readSnapshot) =>
        database
          .transaction(
            Effect.fn('PreparationTest.snapshot')(function* snapshot(tx) {
              insideTransaction = true;
              snapshotCount += 1;
              const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
              return yield* readSnapshot(scoped);
            }),
          )
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                insideTransaction = false;
              }),
            ),
            Effect.mapError(
              () =>
                new OperationContextUnavailable({
                  code: 'operation_context_unavailable',
                  reason: 'Fixture snapshot failed',
                }),
            ),
          ),
    };
    const payload = yield* Schema.decodeEffect(ApplyCommandPayloadSchema)({
      command: {
        _tag: 'CreateInvoiceDraft',
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId,
          resourceType: 'party.registry.counterparty',
          tenantId: scope.tenantId,
        },
        currency: 'CZK',
        direction: 'INCOMING',
        documentNumber: 'PREPARATION-REGRESSION',
        dueDate: '2026-12-31',
        issueDate: '2026-11-02',
        totalMinor: 42_000,
      },
      expectedRevision: 0,
    });
    const assertOutsideSql = () => {
      expect(insideTransaction).toBe(false);
      expect(snapshotCount).toBe(1);
      referenceChecks += 1;
    };
    const validators: FinanceValidators = { invoice: () => Effect.sync(assertOutsideSql) };
    const referenceValidators: FinanceReferenceValidators['Service'] = {
      forScope: (requested) =>
        Effect.sync(() => {
          expect(requested).toBe(context.scope);
          return validators;
        }),
    };
    const factory = yield* prepareApplyCommandServices(payload, context).pipe(
      Effect.provideService(FinanceReferenceValidators, referenceValidators),
    );
    const preparedChecks = referenceChecks;
    expect(preparedChecks).toBeGreaterThan(0);
    const result = yield* database
      .transaction(
        Effect.fn('PreparationTest.commit')(function* commit(tx) {
          insideTransaction = true;
          const scoped = yield* installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([]));
          const services = yield* factory(scoped, scope, context.compositionRevision);
          const revision = yield* services.save(services.prepared.transition.state, services.prepared.current);
          expect(revision).toBe(1);
          const current = yield* services.load();
          expect(current.revision).toBe(1);
          expect(current.state.invoices[0]?.documentNumber).toBe('PREPARATION-REGRESSION');
          const stale = yield* services
            .save(services.prepared.transition.state, services.prepared.current)
            .pipe(Effect.flip);
          expect(Schema.is(FinanceConflict)(stale)).toBe(true);
          for (const changedScope of [
            { ...scope, principalId: scope.tenantId },
            { ...scope, tenantId: scope.principalId },
            { ...scope, legalEntityId: scope.principalId },
            { ...scope, correlationId: 'another-operation' },
          ]) {
            expect(
              Schema.is(OperationContextUnavailable)(
                yield* factory(scoped, changedScope, context.compositionRevision).pipe(Effect.flip),
              ),
            ).toBe(true);
          }
          expect(
            Schema.is(OperationContextUnavailable)(
              yield* factory(scoped, scope, 'another-composition').pipe(Effect.flip),
            ),
          ).toBe(true);
          expect(referenceChecks).toBe(preparedChecks);
          return yield* Effect.fail('fixture-rollback' as const);
        }),
      )
      .pipe(Effect.flip);
    expect(result).toBe('fixture-rollback');
    return yield* Effect.void;
  }),
);
it.layer(nativeBoundary, { excludeTestServices: true })('native command references', (suite) => {
  suite.effect(
    'releases the snapshot before remote validation and keeps final SQL revision CAS',
    () => nativePreparation,
  );
});
