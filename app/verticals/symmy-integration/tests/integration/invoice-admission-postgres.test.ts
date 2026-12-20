import { defineAction, defineTenantModuleEntrypoint, loadDatabaseConnectionPair, runAction } from '@app/core-runtime';
import type { ActionHandlerContext } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { accessWorkloadBindings, principals } from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';

import { AdmitSymmySyncPayloadSchema, AdmitSymmySyncResultSchema } from '../../shared/actions/admit-symmy-sync.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import {
  symmyIntegrationRelations,
  symmyJobRoutes,
  symmySyncAdmissionAttempts,
  symmySyncAdmissions,
} from '../../src/db/schema.ts';
import { orderInvoiceImportOperation } from '../../src/persistence/symmy-invoices-plan.ts';
import { SymmyJobStoreError, symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { makeTestOperationOwner } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import { symmyExecutionRegistration } from '../../src/services/symmy-worker-identity.service.ts';

/** The execution fence of an admission opens only under the admission Action's own key. */
const probeKey = 'integration.symmy.admit-symmy-sync';
const declarationKey = 'integration.symmy.invoice-admission.probe';
type AdmissionStore = Effect.Success<ReturnType<typeof symmyJobStoreFactory>>;
const domainEvents = {};
/** The store call of the real admission Action, without its integration Principal check. */
const probe = defineAction(
  {
    accessDeclaration: {
      key: declarationKey,
      kind: 'action',
      modes: ['run'],
      placement: { group: 'native-fixture', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: `${declarationKey}.access.v1` },
    actionKey: probeKey,
    auditProfile: 'standard',
    domainErrorSchema: SymmyJobStoreError,
    domainEvents,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: probeKey,
      moduleKey: 'integration.symmy',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'optional',
    owningModuleKey: 'integration.symmy',
    payloadSchema: AdmitSymmySyncPayloadSchema,
    policies: [],
    resultSchema: AdmitSymmySyncResultSchema,
    schemaVersion: '1',
  },
  (
    payload: typeof AdmitSymmySyncPayloadSchema.Type,
    context: ActionHandlerContext<typeof domainEvents, AdmissionStore>,
  ) => context.services.admitSync(payload, context.actionInvocationId),
  symmyJobStoreFactory,
);

const openDatabase = (connectionString: string) =>
  PgClient.makeClient({ url: Redacted.make(connectionString) }).pipe(
    Effect.flatMap((client) =>
      makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(Effect.provideService(PgClient.PgClient, client)),
    ),
  );

it.live(
  'answers a replayed invoice admission with its saved plan and refuses another body under its key',
  () =>
    Effect.gen(function* invoiceAdmission() {
      const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
      const admin = yield* openDatabase(connections.admin.connectionString);
      const owner = makeTestOperationOwner({ actions: [probe], moduleId: 'integration.symmy' });
      const fixture = yield* Effect.acquireRelease(
        makeLiveOperationFixture({
          access: 'allowed',
          actionKeys: [probeKey],
          adminConnectionString: Redacted.make(connections.admin.connectionString),
          authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
          authenticationSubjectTypes: ['user', 'api_key'],
          compositionRevision: 'c'.repeat(64),
          managerAuthenticationMethod: 'api_key',
          moduleKeys: ['integration.symmy'],
          ownerRegistration: owner.ownerRegistration,
          runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
        }),
        (value) => value.close().pipe(Effect.orDie),
      );
      const { tenantId } = fixture;
      const executorId = crypto.randomUUID();
      const routeId = crypto.randomUUID();
      const policy = { policyId: 'invoice-retention', revision: 'v1' };
      yield* Effect.addFinalizer(() =>
        admin
          .delete(symmySyncAdmissionAttempts)
          .where(eq(symmySyncAdmissionAttempts.tenantId, tenantId))
          .pipe(
            Effect.andThen(admin.delete(symmySyncAdmissions).where(eq(symmySyncAdmissions.tenantId, tenantId))),
            Effect.andThen(admin.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId))),
            Effect.orDie,
          ),
      );
      // The system Principal the import is pinned to.
      yield* admin.insert(principals).values({
        displayName: 'Symmy invoice import',
        kind: 'system',
        principalId: executorId,
        status: 'active',
        systemWorkloadKey: symmyExecutionRegistration.jobKey,
        tenantId,
      });
      yield* admin.insert(accessWorkloadBindings).values({
        bindingId: crypto.randomUUID(),
        incarnation: crypto.randomUUID(),
        principalId: executorId,
        revokedAt: null,
        status: 'active',
        tenantId,
        workloadKey: 'commerce.order.symmy-invoice-import',
      });
      yield* admin.insert(symmyJobRoutes).values({
        active: true,
        fixtureIds: ['INTERNAL_C14'],
        fixturePlan: Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
          items: [
            {
              effects: [{ effectKey: 'invoices', operation: orderInvoiceImportOperation }],
              itemKey: 'invoice',
              source: { entityKind: 'INVOICE', issuerId: 'erp', sourceNamespace: 'erp', sourceRecordId: 'route' },
            },
          ],
        }),
        lifecyclePolicy: policy,
        mappingVersion: 'v1',
        principalId: fixture.manager.principalId,
        routeId,
        routeKey: 'invoicesBatch',
        routeRevision: 'r1',
        tenantId,
      });
      const input = Schema.decodeUnknownSync(AdmitSymmySyncPayloadSchema)({
        idempotencyKey: 'invoice-run',
        invoices: [
          {
            amount: '121.00',
            currencyCode: 'CZK',
            invoiceNumber: 'INV-1',
            issuedAt: '2026-01-31',
            orderNumber: '0000000001',
          },
        ],
        routeKey: 'invoicesBatch',
      });
      const admit = (payload: typeof input) =>
        runAction({
          payload,
          principal: fixture.manager,
          registration: probe,
          transport: {
            correlationId: crypto.randomUUID(),
            idempotencyKey: crypto.randomUUID(),
            targetModuleKey: 'integration.symmy',
          },
        }).pipe(
          Effect.provide(fixture.layer),
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              ONTOS_SYMMY_JOB_RETENTION_POLICIES: JSON.stringify([
                {
                  ...policy,
                  governanceLegalEntityId: fixture.legalEntityId,
                  retentionMs: 86_400_000,
                  routeId,
                  targetLegalEntityId: null,
                  tenantId,
                },
              ]),
            }),
          ),
        );

      const first = yield* admit(input);
      assert('plan' in first);
      expect(first).toMatchObject({ replayed: false, tenantId });
      const [effect] = first.plan.items[0].effects;
      assert.isDefined(effect);
      expect(effect).toMatchObject({
        executorPrincipalId: executorId,
        ref: { operation: orderInvoiceImportOperation },
      });
      expect(effect.intent).toHaveProperty('payload.invoices');
      expect(effect.requestHash).toMatch(/^[0-9a-f]{64}$/u);

      const replay = yield* admit(input);
      assert('plan' in replay);
      expect(replay).toMatchObject({ admissionId: first.admissionId, replayed: true });
      expect(replay.plan.items).toEqual(first.plan.items);

      const [row] = input.invoices ?? [];
      assert.isDefined(row);
      expect(yield* admit({ ...input, invoices: [{ ...row, amount: '-121.00' }] }).pipe(Effect.flip)).toMatchObject({
        code: 'idempotency_conflict',
      });
      expect(
        yield* admin.select().from(symmySyncAdmissions).where(eq(symmySyncAdmissions.tenantId, tenantId)),
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer))),
  60_000,
);
