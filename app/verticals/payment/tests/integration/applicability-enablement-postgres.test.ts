import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import {
  defineDatabaseIdentityEnrollment,
  readVerifiedGatewayCompositionRevision,
  trustVerifiedGatewayPrincipalContext,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { makeReadTestHarness, withTrustedClock } from '@app/core-runtime/testing/reads';
import type { ReadTestHarnessOptions } from '@app/core-runtime/testing/reads';
import { PaymentTermDefinitionSnapshotSchema } from '@app/payment-term-catalog-contracts/payment-term';
import { DateTime, Deferred, Effect, Fiber, Layer, Match, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import type { ConfigurePaymentMethodEnablementPayload } from '../../shared/actions/configure-payment-method-enablement.ts';
import type { PaymentMethodApplicabilityRequest } from '../../shared/apis/payment-method-applicability.ts';
import { PaymentMethodEnablementConflict } from '../../shared/domain/applicability-errors.ts';
import { paymentUnavailable, PaymentUnavailable } from '../../shared/domain/payment-unavailable.ts';
import type { PaymentMethod, PaymentTermOrigin } from '../../shared/domain/payment-vocabulary.ts';
import { configurePaymentMethodEnablementAction } from '../../src/actions/configure-payment-method-enablement.action.ts';
import { paymentMethodApplicabilityRead } from '../../src/api/payment-method-applicability.read.ts';
import { paymentProductionOwnerPortsLive } from '../../api/payment-production-layers.ts';
import { PaymentTermOwnerTransport } from '../../src/integrations/payment-term-evidence.ts';
import { computePaymentMaterialHash } from '../../src/persistence/payment-aggregate-persistence.ts';
import { paymentApplicabilityPersistenceForTransaction } from '../../src/persistence/payment-applicability-persistence.ts';
import type {
  ConfigurePaymentMethodEnablementInput,
  PaymentApplicabilityPersistence,
} from '../../src/persistence/payment-applicability-persistence.ts';
import { PaymentPurchaseEvidencePort } from '../../src/ports/purchase-evidence-port.ts';
import type { PaymentPurchaseEvidence } from '../../src/ports/purchase-evidence-port.ts';
import { paymentRegistration } from '../../vertical.registration.ts';
import {
  applicabilityOwnerEvidenceFixture,
  codSupported,
  GOPAY_PRODUCTION,
  immediateSnapshot,
  netDaysSnapshot,
  notUsableTerm,
  OWNER_EVIDENCE_UNAVAILABLE,
  pickupSupported,
  purchasingContextFor,
  termRefFor,
  usableTerm,
} from '../support/applicability-owner-evidence.fixture.ts';
import {
  makePaymentTermOwnerComposition,
  paymentTermFixtureDeployment,
} from '../support/payment-term-owner-composition.fixture.ts';
import {
  awaitQueuedLockWaiters,
  failureCodeOf,
  inScope,
  makeTestScope,
  operationalScopeOf,
  paymentTestRelations,
  provenanceFor,
  randomUuid,
} from './database-fixture.ts';
import type { PaymentTestDatabase, PaymentTestScope } from './database-fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * #1147 native evidence for A1 `configure-payment-method-enablement` and R1
 * `payment-method-applicability`: owner persistence on the worktree PostgreSQL as the shared runtime
 * role under forced RLS, the enablement row lock under real concurrency, and both entrypoints run
 * through their registered descriptors and the Core Action/Read runtimes.
 */

type PaymentTestTransaction = Parameters<Parameters<PaymentTestDatabase['transaction']>[0]>[0];

const withApplicability = <Value, Failure>(
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
  operation: (persistence: PaymentApplicabilityPersistence) => Effect.Effect<Value, Failure>,
) =>
  database.transaction((transaction: PaymentTestTransaction) =>
    Effect.gen(function* scopedApplicabilityPersistence() {
      const scoped = yield* installOperationalScope(
        transaction,
        operationalScopeOf(scope),
        defineDatabaseIdentityEnrollment([]),
      );
      return yield* operation(paymentApplicabilityPersistenceForTransaction(scoped));
    }).pipe(withTrustedClock(transaction)),
  );

const nativeDatabase = Effect.gen(function* nativeDatabase() {
  const { admin, runtime: runtimeClient } = yield* testDatabaseClients;
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, paymentTestRelations);
  return { admin, runtime, runtimeClient };
});

const configureInput = Effect.fn('ApplicabilityTest.configureInput')(function* configureInput(
  scope: PaymentTestScope,
  input: Omit<ConfigurePaymentMethodEnablementInput, 'provenance'>,
) {
  return { ...input, provenance: yield* provenanceFor(scope) } satisfies ConfigurePaymentMethodEnablementInput;
});

const revisionHistory = (client: PgClient.PgClient, scope: PaymentTestScope, method: PaymentMethod) =>
  inScope(
    client,
    scope,
    client.unsafe<{ readonly enabled: boolean; readonly revision: number }>(
      `select enabled, revision from payment.method_enablement_revisions
       where method = $1 order by revision`,
      [method],
    ),
  ).pipe(Effect.map((rows) => rows.map(({ enabled, revision }) => ({ enabled, revision }))));

const countRows = (client: PgClient.PgClient, scope: PaymentTestScope, table: string) =>
  inScope(
    client,
    scope,
    client.unsafe<{ readonly count: number }>(`select count(*)::integer as count from ${table}`),
  ).pipe(Effect.map((rows) => rows[0]?.count ?? -1));

/** Waits until PostgreSQL reports the second configuration queued on the enablement the holder locked. */
const awaitBlockedWaiter = (admin: PgClient.PgClient, holderPid: number) =>
  awaitQueuedLockWaiters(admin, { expected: 1, holderPid, statementLike: '%"method_enablements"%' });

/** The backend of the transaction this effect runs in, published to the racers of its row lock. */
const holderPidOf = (client: PgClient.PgClient) =>
  client
    .unsafe<{ readonly pid: number }>('select pg_backend_pid() as pid')
    .pipe(Effect.map((rows) => rows[0]?.pid ?? 0));

const isEnablementFailure = Schema.is(Schema.Union([PaymentMethodEnablementConflict, PaymentUnavailable]));
const isPaymentUnavailable = Schema.is(PaymentUnavailable);

/**
 * The real owner persistence, each call in its own Core-scoped native transaction. Bound into the
 * Core Action harness, whose own invocation bookkeeping is scripted, so the registered handler,
 * payload decoding, access gate and problem mapping run while the owner write is native.
 */
const nativeApplicabilityServices = (
  database: PaymentTestDatabase,
  scope: PaymentTestScope,
): PaymentApplicabilityPersistence => ({
  configureEnablement: (input) =>
    withApplicability(database, scope, (persistence) => persistence.configureEnablement(input)).pipe(
      Effect.mapError((failure) =>
        isEnablementFailure(failure) ? failure : paymentUnavailable('Native transaction failed', failure),
      ),
    ),
  loadCurrentEnablements: (customerConfigurationId) =>
    withApplicability(database, scope, (persistence) =>
      persistence.loadCurrentEnablements(customerConfigurationId),
    ).pipe(
      Effect.mapError((failure) =>
        isPaymentUnavailable(failure) ? failure : paymentUnavailable('Native transaction failed', failure),
      ),
    ),
});

const principalOf = (scope: PaymentTestScope) => ({
  authBindingId: scope.principalId,
  authContextRef: 'better-auth-session:payment-applicability-tests',
  authMethod: 'session' as const,
  legalEntityId: scope.legalEntityId,
  principalId: scope.principalId,
  tenantId: scope.tenantId,
});

describe('#1147 A1 method enablement — native persistence', () => {
  it.live('#1147 A1 persists Current enablement with an append-only revision history and truthful provenance', () =>
    Effect.scoped(
      Effect.gen(function* enablementHistory() {
        const { runtime, runtimeClient } = yield* nativeDatabase;
        const scope = yield* makeTestScope;
        const base = { customerConfigurationId: 'cc-history', method: 'BANK_TRANSFER_ADVANCE' as const };

        const firstInput = yield* configureInput(scope, {
          ...base,
          enabled: true,
          expectedRevision: Option.none(),
          reason: 'Launch bank transfer',
        });
        const first = yield* withApplicability(runtime, scope, (p) => p.configureEnablement(firstInput));
        expect(first.changed).toBe(true);
        expect(first.record.revision).toBe(1);
        expect(first.record.provenance).toEqual(firstInput.provenance);

        const disable = yield* configureInput(scope, {
          ...base,
          enabled: false,
          expectedRevision: Option.some(1),
          reason: 'Pause bank transfer',
        });
        const second = yield* withApplicability(runtime, scope, (p) => p.configureEnablement(disable));
        expect([second.changed, second.record.revision, second.record.enabled]).toEqual([true, 2, false]);

        // Re-stating the Current state appends nothing.
        const unchanged = yield* configureInput(scope, {
          ...base,
          enabled: false,
          expectedRevision: Option.some(2),
          reason: 'Still paused',
        });
        const noOp = yield* withApplicability(runtime, scope, (p) => p.configureEnablement(unchanged));
        expect([noOp.changed, noOp.record.revision, noOp.record.reason]).toEqual([false, 2, 'Pause bank transfer']);

        expect(yield* revisionHistory(runtimeClient, scope, 'BANK_TRANSFER_ADVANCE')).toEqual([
          { enabled: true, revision: 1 },
          { enabled: false, revision: 2 },
        ]);
        const current = yield* withApplicability(runtime, scope, (p) => p.loadCurrentEnablements('cc-history'));
        expect(current).toEqual([{ enabled: false, method: 'BANK_TRANSFER_ADVANCE', revision: 2 }]);
      }),
    ),
  );

  it.live('#1147 A1 a stale, invented or missing expected revision is a typed conflict and changes nothing', () =>
    Effect.scoped(
      Effect.gen(function* staleRevisionConflict() {
        const { runtime, runtimeClient } = yield* nativeDatabase;
        const scope = yield* makeTestScope;
        const base = { customerConfigurationId: 'cc-stale', enabled: true, method: 'DEFERRED_INVOICE' as const };

        const invented = yield* configureInput(scope, {
          ...base,
          expectedRevision: Option.some(3),
          reason: 'Invented revision',
        });
        expect(yield* failureCodeOf(withApplicability(runtime, scope, (p) => p.configureEnablement(invented)))).toBe(
          'payment_method_enablement_revision_conflict',
        );
        const created = yield* configureInput(scope, { ...base, expectedRevision: Option.none(), reason: 'Enable' });
        yield* withApplicability(runtime, scope, (p) => p.configureEnablement(created));

        const blind = yield* configureInput(scope, {
          ...base,
          enabled: false,
          expectedRevision: Option.none(),
          reason: 'Blind overwrite',
        });
        const stale = yield* configureInput(scope, {
          ...base,
          enabled: false,
          expectedRevision: Option.some(2),
          reason: 'Stale',
        });
        for (const input of [blind, stale]) {
          expect(yield* failureCodeOf(withApplicability(runtime, scope, (p) => p.configureEnablement(input)))).toBe(
            'payment_method_enablement_revision_conflict',
          );
        }
        expect(yield* revisionHistory(runtimeClient, scope, 'DEFERRED_INVOICE')).toEqual([
          { enabled: true, revision: 1 },
        ]);
      }),
    ),
  );

  it.live(
    '#1147 A1 two concurrent reconfigurations serialize on the enablement row lock; one wins, one conflicts',
    () =>
      Effect.scoped(
        Effect.gen(function* rowLockSerialization() {
          const { admin, runtime, runtimeClient } = yield* nativeDatabase;
          const scope = yield* makeTestScope;
          const base = { customerConfigurationId: 'cc-race', method: 'CASH_ON_DELIVERY' as const };
          const created = yield* configureInput(scope, {
            ...base,
            enabled: true,
            expectedRevision: Option.none(),
            reason: 'Enable COD',
          });
          yield* withApplicability(runtime, scope, (p) => p.configureEnablement(created));
          const [disableA, disableB] = yield* Effect.all(
            [
              configureInput(scope, {
                ...base,
                enabled: false,
                expectedRevision: Option.some(1),
                reason: 'Operator A',
              }),
              configureInput(scope, {
                ...base,
                enabled: false,
                expectedRevision: Option.some(1),
                reason: 'Operator B',
              }),
            ],
            { concurrency: 1 },
          );
          const changed = yield* Deferred.make<number>();
          const release = yield* Deferred.make<boolean>();

          // A changes the row and holds its lock (uncommitted) until released.
          const first = yield* withApplicability(runtime, scope, (p) =>
            Effect.gen(function* holdLock() {
              const outcome = yield* p.configureEnablement(disableA);
              const backend = yield* holderPidOf(runtimeClient);
              yield* Deferred.succeed(changed, backend);
              yield* Deferred.await(release);
              return outcome;
            }),
          ).pipe(Effect.forkChild);
          const holderPid = yield* Deferred.await(changed);
          const second = yield* failureCodeOf(
            withApplicability(runtime, scope, (p) => p.configureEnablement(disableB)),
          ).pipe(Effect.forkChild);

          // PostgreSQL proves B waits on A's row lock before A commits.
          expect(
            yield* awaitBlockedWaiter(admin, holderPid).pipe(Effect.ensuring(Deferred.succeed(release, true))),
          ).toBeGreaterThan(0);

          const winner = yield* Fiber.join(first);
          expect([winner.changed, winner.record.revision]).toEqual([true, 2]);
          expect(yield* Fiber.join(second)).toBe('payment_method_enablement_revision_conflict');
          expect(yield* revisionHistory(runtimeClient, scope, 'CASH_ON_DELIVERY')).toEqual([
            { enabled: true, revision: 1 },
            { enabled: false, revision: 2 },
          ]);
        }),
      ),
  );

  it.live('#1147 A1 two concurrent first configurations create exactly one revision 1; the other conflicts', () =>
    Effect.scoped(
      Effect.gen(function* firstConfigurationRace() {
        const { admin, runtime, runtimeClient } = yield* nativeDatabase;
        const scope = yield* makeTestScope;
        const base = {
          customerConfigurationId: 'cc-first',
          expectedRevision: Option.none(),
          method: 'ONLINE_GATEWAY' as const,
        };
        const [enableA, enableB] = yield* Effect.all(
          [
            configureInput(scope, { ...base, enabled: true, reason: 'Operator A' }),
            configureInput(scope, { ...base, enabled: false, reason: 'Operator B' }),
          ],
          { concurrency: 1 },
        );
        const inserted = yield* Deferred.make<number>();
        const release = yield* Deferred.make<boolean>();
        const first = yield* withApplicability(runtime, scope, (p) =>
          Effect.gen(function* holdInsert() {
            const outcome = yield* p.configureEnablement(enableA);
            const backend = yield* holderPidOf(runtimeClient);
            yield* Deferred.succeed(inserted, backend);
            yield* Deferred.await(release);
            return outcome;
          }),
        ).pipe(Effect.forkChild);
        const holderPid = yield* Deferred.await(inserted);
        const second = yield* failureCodeOf(
          withApplicability(runtime, scope, (p) => p.configureEnablement(enableB)),
        ).pipe(Effect.forkChild);
        expect(
          yield* awaitBlockedWaiter(admin, holderPid).pipe(Effect.ensuring(Deferred.succeed(release, true))),
        ).toBeGreaterThan(0);

        expect((yield* Fiber.join(first)).record.revision).toBe(1);
        expect(yield* Fiber.join(second)).toBe('payment_method_enablement_revision_conflict');
        expect(yield* revisionHistory(runtimeClient, scope, 'ONLINE_GATEWAY')).toEqual([
          { enabled: true, revision: 1 },
        ]);
      }),
    ),
  );

  it.live('#1147 A1 enablement is scoped to Tenant, Selling Legal Entity and Customer Configuration under RLS', () =>
    Effect.scoped(
      Effect.gen(function* scopeIsolation() {
        const { runtime, runtimeClient } = yield* nativeDatabase;
        const scope = yield* makeTestScope;
        const otherTenant = yield* makeTestScope;
        const otherLegalEntity = { ...scope, legalEntityId: yield* randomUuid };
        const input = yield* configureInput(scope, {
          customerConfigurationId: 'cc-scoped',
          enabled: true,
          expectedRevision: Option.none(),
          method: 'PAY_ON_PICKUP_OR_ON_SITE',
          reason: 'Enable pickup',
        });
        yield* withApplicability(runtime, scope, (p) => p.configureEnablement(input));

        const load = (selected: PaymentTestScope, customerConfigurationId: string) =>
          withApplicability(runtime, selected, (p) => p.loadCurrentEnablements(customerConfigurationId));
        expect(yield* load(scope, 'cc-scoped')).toHaveLength(1);
        expect(yield* load(scope, 'cc-other')).toEqual([]);
        expect(yield* load(otherTenant, 'cc-scoped')).toEqual([]);
        expect(yield* load(otherLegalEntity, 'cc-scoped')).toEqual([]);
        // Raw SQL under the foreign scope sees nothing either: RLS, not only the owner filter.
        expect(yield* countRows(runtimeClient, otherLegalEntity, 'payment.method_enablements')).toBe(0);
        expect(yield* countRows(runtimeClient, otherTenant, 'payment.method_enablement_revisions')).toBe(0);
        // A foreign scope cannot "reconfigure" it: it would create its own, separate configuration.
        const foreign = yield* configureInput(otherTenant, {
          customerConfigurationId: 'cc-scoped',
          enabled: false,
          expectedRevision: Option.some(1),
          method: 'PAY_ON_PICKUP_OR_ON_SITE',
          reason: 'Foreign attempt',
        });
        expect(
          yield* failureCodeOf(withApplicability(runtime, otherTenant, (p) => p.configureEnablement(foreign))),
        ).toBe('payment_method_enablement_revision_conflict');
        expect((yield* load(scope, 'cc-scoped'))[0]?.enabled).toBe(true);
      }),
    ),
  );
});

describe('#1147 A1 configure-payment-method-enablement through the Core Action runtime', () => {
  it.live('#1147 A1 runs through the registered Action descriptor with native owner persistence', () =>
    Effect.scoped(
      Effect.gen(function* actionThroughCore() {
        const { runtime, runtimeClient } = yield* nativeDatabase;
        const scope = yield* makeTestScope;
        const payload: ConfigurePaymentMethodEnablementPayload = {
          customerConfigurationId: 'cc-action',
          enabled: true,
          method: 'BANK_TRANSFER_ADVANCE',
          reason: 'Launch bank transfer',
        };
        const services = [
          bindActionTestServices(configurePaymentMethodEnablementAction, nativeApplicabilityServices(runtime, scope)),
        ];
        const request = {
          payload,
          principal: principalOf(scope),
          registration: configurePaymentMethodEnablementAction,
          transport: { correlationId: 'payment-applicability-a1', idempotencyKey: 'a1-enable-bank' },
        };

        // Principal Permission is separate from the configuration: a denied principal changes nothing.
        const denied = yield* makeActionTestHarness({
          access: 'denied',
          ownerRegistration: paymentRegistration,
          services,
        });
        const refusal = yield* denied.runtime.runAction(request).pipe(Effect.flip);
        expect(Predicate.isTagged(refusal, 'ActionPermissionDenied')).toBe(true);
        expect(denied.snapshot().stages).not.toContain('handler_executed');

        // An inactive Payment module refuses the write at the Core gate.
        const inactive = yield* makeActionTestHarness({
          access: 'allowed',
          moduleState: 'inactive',
          ownerRegistration: paymentRegistration,
          services,
        });
        const gated = yield* inactive.runtime.runAction(request).pipe(Effect.flip);
        expect(Predicate.isTagged(gated, 'ModuleStateDeniedError')).toBe(true);
        expect(yield* countRows(runtimeClient, scope, 'payment.method_enablements')).toBe(0);

        const allowed = yield* makeActionTestHarness({
          access: 'allowed',
          ownerRegistration: paymentRegistration,
          services,
        });
        const result = yield* allowed.runtime.runAction(request);
        expect(result).toMatchObject({
          changed: true,
          customerConfigurationId: 'cc-action',
          enabled: true,
          method: 'BANK_TRANSFER_ADVANCE',
          revision: 1,
        });
        expect(DateTime.formatIso(result.configuredAt)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
        expect(allowed.snapshot().committed).toHaveLength(1);

        // The stored row carries the Core invocation that wrote it.
        const [invocation] = allowed.snapshot().invocations;
        const [row] = yield* inScope(
          runtimeClient,
          scope,
          runtimeClient.unsafe<{ readonly action_invocation_id: string; readonly actor_principal_id: string }>(
            'select action_invocation_id, actor_principal_id from payment.method_enablements',
          ),
        );
        expect(row?.action_invocation_id).toBe(invocation?.actionInvocationId);
        expect(row?.actor_principal_id).toBe(scope.principalId);

        // A stale reconfiguration maps to the generated 409 problem code through the descriptor's errors.
        const stale = yield* allowed.runtime
          .runAction({
            ...request,
            payload: { ...payload, enabled: false, expectedRevision: 7 },
            transport: { correlationId: 'payment-applicability-a1', idempotencyKey: 'a1-stale' },
          })
          .pipe(Effect.flip);
        expect(Predicate.isTagged(stale, 'PaymentMethodEnablementConflict')).toBe(true);
      }),
    ),
  );
});

const positionalRow = (row: readonly unknown[]) => Object.fromEntries(row.map((value, index) => [index, value]));
/** Fixed trusted operation time for the scripted Core admission SQL; evaluation uses the real clock. */
const readOperationTime = DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-09T00:00:00.000Z'));

const readHarness = (
  client: PgClient.PgClient,
  scope: PaymentTestScope,
  composition: Pick<
    ReadTestHarnessOptions,
    'applicationComposition' | 'compositionRevision' | 'expectedDeployment'
  > = {},
) =>
  makeReadTestHarness({
    access: 'allowed',
    // Owner SQL runs on native PostgreSQL as the runtime role under the harness's validated scope.
    executeOwnerQuery: (query) =>
      client.withTransaction(
        client
          .unsafe("select set_config('ontos.tenant_id', $1, true), set_config('ontos.legal_entity_id', $2, true)", [
            query.scope.tenantId,
            query.scope.legalEntityId,
          ])
          .pipe(
            Effect.andThen(client.unsafe(query.sql, [...query.params]).values),
            Effect.map((rows) => rows.map(positionalRow)),
          ),
      ),
    operationTime: readOperationTime,
    ownerAuthorizationDecision: 'allowed',
    ownerRegistration: paymentRegistration,
    scope: operationalScopeOf(scope),
    ...composition,
  });

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  '#1147 R1 payment-method-applicability through the Core Read runtime',
  (suite) => {
    suite.effect('#1147 qualifies exact member and Guest terms through the governed Payment adapter', () =>
      Effect.scoped(
        Effect.gen(function* governedTermResolution() {
          const { runtime, runtimeClient } = yield* nativeDatabase;
          const scope = yield* makeTestScope;
          const buyerId = yield* randomUuid;
          const storefrontId = 'storefront-term-owner';
          const customerConfigurationId = 'cc-governed-bank';
          const paymentTermRef = termRefFor(scope.tenantId, yield* randomUuid);
          for (const method of ['BANK_TRANSFER_ADVANCE', 'DEFERRED_INVOICE'] as const) {
            const enablement = yield* configureInput(scope, {
              customerConfigurationId,
              enabled: true,
              expectedRevision: Option.none(),
              method,
              reason: `Enable ${method}`,
            });
            yield* withApplicability(runtime, scope, (persistence) => persistence.configureEnablement(enablement));
          }

          const composition = yield* makePaymentTermOwnerComposition();
          const compositionRevision = composition.composition.revision;
          const harness = yield* readHarness(runtimeClient, scope, {
            applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(composition)),
            compositionRevision,
            expectedDeployment: paymentTermFixtureDeployment,
          });
          const base = purchasingContextFor(scope.tenantId, buyerId);
          const counterparty = {
            counterpartyRef: {
              moduleId: 'party.registry',
              resourceId: yield* randomUuid,
              resourceType: 'party.registry.counterparty',
              tenantId: scope.tenantId,
            },
            kind: 'COUNTERPARTY',
          } as const;
          const retail = {
            ...base,
            subject: {
              kind: 'PROFILE',
              profileRef: {
                moduleId: 'commerce.customer-context',
                resourceId: buyerId,
                resourceType: 'commerce.customer-context.retail-customer-profile',
                tenantId: scope.tenantId,
              },
            },
          } as const;
          const guest = {
            ...base,
            subject: { guestEvidenceRef: 'guest-owner-fact', guestSessionRef: 'guest-session', kind: 'GUEST' },
          } as const;
          const amount = { amountMinor: 25_000, currency: 'CZK' } as const;
          // Authentication itself is outside this fixture. Core must still preserve its verified provenance.
          const principal = trustVerifiedGatewayPrincipalContext(
            { ...principalOf(scope), trustedStorefrontId: storefrontId },
            compositionRevision,
          );
          const read = (
            purchasingContext: PaymentMethodApplicabilityRequest['purchasingContext'],
            payable: number = amount.amountMinor,
            method: 'BANK_TRANSFER_ADVANCE' | 'DEFERRED_INVOICE' = 'BANK_TRANSFER_ADVANCE',
            paymentTermOrigin?: PaymentTermOrigin,
          ) => {
            const v1Input: PaymentMethodApplicabilityRequest = {
              amount: { ...amount, amountMinor: payable },
              branches: [{ method }],
              customerConfigurationId,
              paymentTermRef,
              purchasingContext,
            };
            return harness.runtime.runRead({
              input: paymentTermOrigin === undefined ? v1Input : { ...v1Input, paymentTermOrigin },
              principal,
              registration: paymentMethodApplicabilityRead,
              transport: { correlationId: 'payment-applicability-governed-terms' },
            });
          };

          const absent = yield* read(retail).pipe(
            Effect.provideContext(yield* Layer.build(paymentProductionOwnerPortsLive)),
          );
          expect(absent.branches[0]?.outcome).toBe('UNAVAILABLE_TO_VERIFY');

          const resolved = {
            _tag: 'EXPLICIT_CHOICE',
            definition: immediateSnapshot(paymentTermRef),
            policyRevision: 'policy-1',
            policySource: 'storefront',
            purchasingContextRevision: base.contextRevision,
            resolvedAt: '2026-11-09T00:00:00.000Z',
          } as const;
          const calls: string[] = [];
          const transport = Layer.succeed(PaymentTermOwnerTransport, {
            acquire: ({ audience, subject }) => {
              expect(audience).toBe('commerce-customer-context');
              const delegatedScope = Match.value(subject).pipe(
                Match.tag('Assertion', ({ scope: original }) => original),
                Match.orElse(() => null),
              );
              expect(delegatedScope).toMatchObject(principal);
              expect(readVerifiedGatewayCompositionRevision(delegatedScope)).toBe(compositionRevision);
              return Effect.succeed({
                apiBaseUrl: 'https://gateway.test/commerce-customer-context/',
                authorization: 'Bearer fixture-ccc',
                compositionRevision,
                expiresAt: 1_800_000_000,
              });
            },
            executeGuest: (request) => {
              expect(request).toMatchObject({ purchasingContext: { storefrontId } });
              if (request.explicitChoice === undefined) {
                // No choice was stated: the Guest policy default is what the owner resolves.
                calls.push('guest-default');
                return Effect.succeed({ ...resolved, _tag: 'POLICY_FALLBACK', customerPaymentTermsRevision: null });
              }
              calls.push('guest');
              expect(request.explicitChoice).toEqual(paymentTermRef);
              return Effect.succeed({ ...resolved, customerPaymentTermsRevision: null });
            },
            executeProfile: (request) => {
              if (request.authorizationSubject.kind === 'COUNTERPARTY') {
                calls.push('counterparty');
                expect(request.authorizationSubject).toEqual(counterparty);
                return Effect.succeed({
                  ...resolved,
                  customerPaymentTermsRevision: 1,
                  definition: netDaysSnapshot(paymentTermRef, 14),
                });
              }
              if (request.explicitChoice === undefined) {
                calls.push('retail-preference');
                return Effect.succeed({
                  ...resolved,
                  _tag: 'PREFERRED_ENTITLEMENT',
                  customerPaymentTermsRevision: 3,
                  sourceEntitlementRef: {
                    moduleId: 'commerce.customer-context',
                    resourceId: '77777777-7777-4777-8777-777777777777',
                    resourceType: 'commerce.customer-context.customer-payment-term-entitlement',
                    tenantId: scope.tenantId,
                  },
                  sourcePreferenceEffectiveFrom: '2026-11-01T00:00:00.000Z',
                });
              }
              calls.push('retail');
              expect(request).toMatchObject({
                authorizationSubject: { kind: 'RETAIL' },
                explicitChoice: paymentTermRef,
                profileRef: retail.subject.profileRef,
                purchasingContext: { storefrontId },
              });
              return Effect.succeed({ ...resolved, customerPaymentTermsRevision: 1 });
            },
          });
          const withPurchase = (
            purchasingContext: PaymentPurchaseEvidence['purchasingContext'],
            paymentTermOrigin: PaymentTermOrigin = 'EXPLICIT_CHOICE',
            authorizationSubject?: PaymentPurchaseEvidence['authorizationSubject'],
          ) => {
            const purchase: PaymentPurchaseEvidence = {
              ...scope,
              customerConfigurationId,
              evidenceRef: 'fixture-current-purchase',
              payableAmount: amount,
              paymentTermOrigin,
              paymentTermRef,
              purchaseCorrelationId: 'fixture-correlation',
              purchasingContext,
              storefrontId,
            };
            const verified = authorizationSubject === undefined ? purchase : { ...purchase, authorizationSubject };
            return Layer.build(
              paymentProductionOwnerPortsLive.pipe(
                Layer.provide(transport),
                Layer.provide(
                  Layer.succeed(PaymentPurchaseEvidencePort, { readCurrent: () => Effect.succeed(verified) }),
                ),
              ),
            );
          };
          const retailOwners = yield* withPurchase(retail, 'EXPLICIT_CHOICE', { kind: 'RETAIL' });
          const forged = yield* read(retail, amount.amountMinor + 1).pipe(Effect.provideContext(retailOwners));
          expect(forged.branches[0]?.outcome).toBe('UNAVAILABLE_TO_VERIFY');
          expect(calls).toEqual([]);
          const exact = yield* read(retail).pipe(Effect.provideContext(retailOwners));
          expect(exact.branches[0]?.outcome).toBe('AVAILABLE');
          const guestResult = yield* read(guest).pipe(Effect.provideContext(yield* withPurchase(guest)));
          expect(guestResult.branches[0]?.outcome).toBe('AVAILABLE');
          const retailDeferred = yield* read(retail, amount.amountMinor, 'DEFERRED_INVOICE').pipe(
            Effect.provideContext(retailOwners),
          );
          expect(retailDeferred.branches[0]?.outcome).toBe('INCOMPATIBLE_TERM');
          const counterpartyDeferred = yield* read(base, amount.amountMinor, 'DEFERRED_INVOICE').pipe(
            Effect.provideContext(yield* withPurchase(base, 'EXPLICIT_CHOICE', counterparty)),
          );
          expect(counterpartyDeferred.branches[0]?.outcome).toBe('AVAILABLE');
          expect(calls).toEqual(['retail', 'guest', 'counterparty']);

          // #2128: a Guest policy default and a retail entitled preference keep their actual origin end to end.
          const termOriginOf = (result: typeof exact) =>
            Match.value(result.branches[0]).pipe(
              Match.when({ outcome: 'AVAILABLE' }, ({ term }) => term.origin),
              Match.orElse((branch) => branch?.outcome),
            );
          const guestDefaultOwners = yield* withPurchase(guest, 'POLICY_FALLBACK');
          // A v1 request (no origin) for a defaulted purchase would restate the default as a choice: refused unasked.
          const relabelled = yield* read(guest).pipe(Effect.provideContext(guestDefaultOwners));
          expect(termOriginOf(relabelled)).toBe('UNAVAILABLE_TO_VERIFY');
          // A Guest has no entitled preference, whatever the caller and purchase owner state.
          const guestPreference = yield* read(
            guest,
            amount.amountMinor,
            'BANK_TRANSFER_ADVANCE',
            'PREFERRED_ENTITLEMENT',
          ).pipe(Effect.provideContext(yield* withPurchase(guest, 'PREFERRED_ENTITLEMENT')));
          expect(termOriginOf(guestPreference)).toBe('UNAVAILABLE_TO_VERIFY');
          expect(calls).toEqual(['retail', 'guest', 'counterparty']);
          const guestDefault = yield* read(guest, amount.amountMinor, 'BANK_TRANSFER_ADVANCE', 'POLICY_FALLBACK').pipe(
            Effect.provideContext(guestDefaultOwners),
          );
          expect(termOriginOf(guestDefault)).toBe('POLICY_FALLBACK');
          const retailPreference = yield* read(
            retail,
            amount.amountMinor,
            'BANK_TRANSFER_ADVANCE',
            'PREFERRED_ENTITLEMENT',
          ).pipe(Effect.provideContext(yield* withPurchase(retail, 'PREFERRED_ENTITLEMENT', { kind: 'RETAIL' })));
          expect(termOriginOf(retailPreference)).toBe('PREFERRED_ENTITLEMENT');
          // The owner resolving the preference where the purchase evidences a policy default is never a substitute.
          const retailFallbackClaim = yield* read(
            retail,
            amount.amountMinor,
            'BANK_TRANSFER_ADVANCE',
            'POLICY_FALLBACK',
          ).pipe(Effect.provideContext(yield* withPurchase(retail, 'POLICY_FALLBACK', { kind: 'RETAIL' })));
          expect(termOriginOf(retailFallbackClaim)).toBe('UNAVAILABLE_TO_VERIFY');
          expect(calls).toEqual([
            'retail',
            'guest',
            'counterparty',
            'guest-default',
            'retail-preference',
            'retail-preference',
          ]);
          // Explicit-choice evidence keeps its v1 audit reference; a default's reference is distinct.
          const evidenceRefOf = (result: typeof exact) =>
            Match.value(result.branches[0]).pipe(
              Match.when({ outcome: 'AVAILABLE' }, ({ term }) => term.entitlementEvidenceRef),
              Match.orElse((branch) => branch?.outcome),
            );
          const v1Material = yield* computePaymentMaterialHash({
            customerPaymentTermsRevision: null,
            entitlementRef: null,
            policyRevision: resolved.policyRevision,
            policySource: resolved.policySource,
            purchaseEvidenceRef: 'fixture-current-purchase',
            purchasingContextRevision: base.contextRevision,
            semanticRevisionId: resolved.definition.semanticRevisionId,
          });
          expect(evidenceRefOf(guestResult)).toBe(`ccc:${v1Material}`);
          expect(evidenceRefOf(guestDefault)).toMatch(/^ccc:[0-9a-f]{64}$/u);
          expect(evidenceRefOf(guestDefault)).not.toBe(evidenceRefOf(guestResult));
        }),
      ),
    );
    suite.effect(
      '#1147 R1 evaluates native Current enablement per branch (COD outage, bank AVAILABLE) and writes nothing',
      () =>
        Effect.scoped(
          Effect.gen(function* readThroughCore() {
            const { runtime, runtimeClient } = yield* nativeDatabase;
            const scope = yield* makeTestScope;
            const termRef = termRefFor(scope.tenantId, yield* randomUuid);
            for (const method of ['BANK_TRANSFER_ADVANCE', 'CASH_ON_DELIVERY', 'ONLINE_GATEWAY'] as const) {
              const input = yield* configureInput(scope, {
                customerConfigurationId: 'cc-read',
                enabled: true,
                expectedRevision: Option.none(),
                method,
                reason: `Enable ${method}`,
              });
              yield* withApplicability(runtime, scope, (p) => p.configureEnablement(input));
            }
            const owners = applicabilityOwnerEvidenceFixture({
              codCapability: () => OWNER_EVIDENCE_UNAVAILABLE,
              enabledGatewayBindings: [GOPAY_PRODUCTION],
              pickupCapability: pickupSupported,
              termUse: () => usableTerm(netDaysSnapshot(termRef, 14), 'entitlement-A'),
            });
            const harness = yield* readHarness(runtimeClient, scope);
            const read = (branches: PaymentMethodApplicabilityRequest['branches']) =>
              harness.runtime
                .runRead({
                  input: {
                    amount: { amountMinor: 250_000, currency: 'CZK' },
                    branches,
                    customerConfigurationId: 'cc-read',
                    paymentTermRef: termRef,
                    purchasingContext: purchasingContextFor(scope.tenantId, 'buyer-read'),
                  },
                  principal: principalOf(scope),
                  registration: paymentMethodApplicabilityRead,
                  transport: { correlationId: 'payment-applicability-r1' },
                })
                .pipe(Effect.provideContext(owners.context));

            const first = yield* read([
              { deliveryOfferRef: 'offer-ppl-parcel', method: 'CASH_ON_DELIVERY' },
              { method: 'BANK_TRANSFER_ADVANCE' },
              { method: 'ONLINE_GATEWAY', selectedBinding: GOPAY_PRODUCTION },
              { method: 'DEFERRED_INVOICE' },
            ]);
            expect(first.branches.map(({ method, outcome }) => `${method}:${outcome}`)).toEqual([
              'CASH_ON_DELIVERY:UNAVAILABLE_TO_VERIFY',
              'BANK_TRANSFER_ADVANCE:AVAILABLE',
              'ONLINE_GATEWAY:AVAILABLE',
              'DEFERRED_INVOICE:NOT_ENABLED',
            ]);
            expect(first.paymentTermRef).toEqual(termRef);
            expect(harness.snapshot().ownerQueries.length).toBeGreaterThan(0);

            // A1 disables bank transfer; the next Current read reflects it, nothing else changes.
            const disable = yield* configureInput(scope, {
              customerConfigurationId: 'cc-read',
              enabled: false,
              expectedRevision: Option.some(1),
              method: 'BANK_TRANSFER_ADVANCE',
              reason: 'Pause bank transfer',
            });
            yield* withApplicability(runtime, scope, (p) => p.configureEnablement(disable));
            const second = yield* read([{ method: 'BANK_TRANSFER_ADVANCE' }]);
            expect(second.branches).toEqual([
              {
                findings: [{ check: 'METHOD_ENABLEMENT', outcome: 'NOT_ENABLED', reason: 'DISABLED' }],
                method: 'BANK_TRANSFER_ADVANCE',
                outcome: 'NOT_ENABLED',
              },
            ]);

            // Pure Current read: no Payment intent, operation or collection is recorded.
            expect(yield* countRows(runtimeClient, scope, 'payment.payments')).toBe(0);
            expect(yield* countRows(runtimeClient, scope, 'payment.payment_operations')).toBe(0);
            expect(yield* countRows(runtimeClient, scope, 'payment.observations')).toBe(0);
            expect(paymentMethodApplicabilityRead.descriptor.entrypoint.access).toBe('read');
          }),
        ),
    );

    suite.effect('#1147 R1 another Tenant or Legal Entity never sees this enablement', () =>
      Effect.scoped(
        Effect.gen(function* readScopeIsolation() {
          const { runtime, runtimeClient } = yield* nativeDatabase;
          const scope = yield* makeTestScope;
          const foreign = { ...scope, legalEntityId: yield* randomUuid };
          const input = yield* configureInput(scope, {
            customerConfigurationId: 'cc-isolated',
            enabled: true,
            expectedRevision: Option.none(),
            method: 'BANK_TRANSFER_ADVANCE',
            reason: 'Enable',
          });
          yield* withApplicability(runtime, scope, (p) => p.configureEnablement(input));
          const termRef = termRefFor(foreign.tenantId, yield* randomUuid);
          const owners = applicabilityOwnerEvidenceFixture({
            codCapability: codSupported,
            enabledGatewayBindings: [],
            pickupCapability: pickupSupported,
            termUse: () => usableTerm(netDaysSnapshot(termRef, 14), 'entitlement-A'),
          });
          const harness = yield* readHarness(runtimeClient, foreign);
          const result = yield* harness.runtime
            .runRead({
              input: {
                amount: { amountMinor: 250_000, currency: 'CZK' },
                branches: [{ method: 'BANK_TRANSFER_ADVANCE' }],
                customerConfigurationId: 'cc-isolated',
                paymentTermRef: termRef,
                purchasingContext: purchasingContextFor(foreign.tenantId, 'buyer-isolated'),
              },
              principal: principalOf(foreign),
              registration: paymentMethodApplicabilityRead,
              transport: { correlationId: 'payment-applicability-r1-foreign' },
            })
            .pipe(Effect.provideContext(owners.context));
          expect(result.branches.map(({ outcome }) => outcome)).toEqual(['NOT_ENABLED']);
          expect(owners.calls.termMethods).toEqual([]);
        }),
      ),
    );

    suite.effect(
      '#1147 R1 asks the term owner about the exact buyer, Channel and Commerce Market, so two buyers of one configuration get their own Current entitlement',
      () =>
        Effect.scoped(
          Effect.gen(function* buyerScopedEntitlement() {
            const { runtime, runtimeClient } = yield* nativeDatabase;
            const scope = yield* makeTestScope;
            const termRef = termRefFor(scope.tenantId, yield* randomUuid);
            const enable = yield* configureInput(scope, {
              customerConfigurationId: 'cc-buyers',
              enabled: true,
              expectedRevision: Option.none(),
              method: 'DEFERRED_INVOICE',
              reason: 'Enable deferred invoice',
            });
            yield* withApplicability(runtime, scope, (p) => p.configureEnablement(enable));
            // Customer Context: buyer A holds a Current NET_DAYS entitlement, buyer B's entitlement is not Current.
            const owners = applicabilityOwnerEvidenceFixture({
              codCapability: codSupported,
              enabledGatewayBindings: [],
              pickupCapability: pickupSupported,
              termUse: (_method, purchase) =>
                Match.value(purchase).pipe(
                  Match.tag('PURCHASING_CONTEXT', ({ purchasingContext: { subject } }) =>
                    subject.kind === 'PROFILE' && subject.profileRef.resourceId === 'buyer-a'
                      ? usableTerm(netDaysSnapshot(termRef, 14), 'entitlement-buyer-a')
                      : notUsableTerm(termRef, 'ENTITLEMENT_NOT_CURRENT'),
                  ),
                  Match.orElse(() => notUsableTerm(termRef, 'ENTITLEMENT_NOT_CURRENT')),
                ),
            });
            const harness = yield* readHarness(runtimeClient, scope);
            const read = (buyerProfileId: string) =>
              harness.runtime
                .runRead({
                  input: {
                    amount: { amountMinor: 250_000, currency: 'CZK' },
                    branches: [{ method: 'DEFERRED_INVOICE' }],
                    customerConfigurationId: 'cc-buyers',
                    paymentTermRef: termRef,
                    purchasingContext: purchasingContextFor(scope.tenantId, buyerProfileId, {
                      channelId: 'channel-b2b',
                      marketId: 'market-cz',
                    }),
                  },
                  principal: principalOf(scope),
                  registration: paymentMethodApplicabilityRead,
                  transport: { correlationId: `payment-applicability-r1-${buyerProfileId}` },
                })
                .pipe(Effect.provideContext(owners.context));

            const buyerA = yield* read('buyer-a');
            const buyerB = yield* read('buyer-b');
            expect(buyerA.branches.map(({ outcome }) => outcome)).toEqual(['AVAILABLE']);
            expect(buyerB.branches).toEqual([
              {
                findings: [{ check: 'PAYMENT_TERM', outcome: 'INCOMPATIBLE_TERM', reason: 'ENTITLEMENT_NOT_CURRENT' }],
                method: 'DEFERRED_INVOICE',
                outcome: 'INCOMPATIBLE_TERM',
              },
            ]);
            expect(buyerA.purchasingContext).toEqual(purchasingContextFor(scope.tenantId, 'buyer-a'));
            expect(owners.calls.termPurchases).toEqual([
              { _tag: 'PURCHASING_CONTEXT', purchasingContext: purchasingContextFor(scope.tenantId, 'buyer-a') },
              { _tag: 'PURCHASING_CONTEXT', purchasingContext: purchasingContextFor(scope.tenantId, 'buyer-b') },
            ]);
          }),
        ),
    );

    suite.effect('#1147 R1 a USABLE term answer whose C15 snapshot is already retired is not AVAILABLE', () =>
      Effect.scoped(
        Effect.gen(function* retiredSnapshotIsNotCurrent() {
          const { runtime, runtimeClient } = yield* nativeDatabase;
          const scope = yield* makeTestScope;
          const termRef = termRefFor(scope.tenantId, yield* randomUuid);
          const enable = yield* configureInput(scope, {
            customerConfigurationId: 'cc-retired',
            enabled: true,
            expectedRevision: Option.none(),
            method: 'DEFERRED_INVOICE',
            reason: 'Enable deferred invoice',
          });
          yield* withApplicability(runtime, scope, (p) => p.configureEnablement(enable));
          const retired = yield* Schema.decodeUnknownEffect(PaymentTermDefinitionSnapshotSchema)({
            ...netDaysSnapshot(termRef, 14),
            lifecycle: {
              effectiveFrom: '2026-01-01T00:00:00.000Z',
              effectiveTo: '2026-02-01T00:00:00.000Z',
              state: 'RETIRED',
            },
          });
          const owners = applicabilityOwnerEvidenceFixture({
            codCapability: codSupported,
            enabledGatewayBindings: [],
            pickupCapability: pickupSupported,
            termUse: () => usableTerm(retired, 'entitlement-A'),
          });
          const harness = yield* readHarness(runtimeClient, scope);
          const result = yield* harness.runtime
            .runRead({
              input: {
                amount: { amountMinor: 250_000, currency: 'CZK' },
                branches: [{ method: 'DEFERRED_INVOICE' }],
                customerConfigurationId: 'cc-retired',
                paymentTermRef: termRef,
                purchasingContext: purchasingContextFor(scope.tenantId, 'buyer-a'),
              },
              principal: principalOf(scope),
              registration: paymentMethodApplicabilityRead,
              transport: { correlationId: 'payment-applicability-r1-retired' },
            })
            .pipe(Effect.provideContext(owners.context));
          expect(result.branches).toEqual([
            {
              findings: [{ check: 'PAYMENT_TERM', outcome: 'CONFLICTING_CONFIGURATION', reason: 'TERM_RETIRED' }],
              method: 'DEFERRED_INVOICE',
              outcome: 'CONFLICTING_CONFIGURATION',
            },
          ]);
        }),
      ),
    );
  },
);
