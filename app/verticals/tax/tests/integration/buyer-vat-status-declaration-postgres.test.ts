import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../../../../packages/core-runtime/tests/support/database-identities.ts';
import { ImportBuyerVatStatusPayloadSchema } from '../../shared/actions/import-buyer-vat-status.ts';
import { NodeCrypto } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { ConfigProvider, DateTime, Effect, Exit, Match, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import {
  DeclareBuyerVatStatusPayloadSchema,
  DeclareBuyerVatStatusResultSchema,
} from '../../shared/actions/buyer-vat-status-declaration.ts';
import { taxBuyerVatStatusDeclarations, taxRelations } from '../../src/database/schema.ts';
import { buyerVatStatusDeclarationsForScope } from '../../src/services/buyer-vat-status-declaration.service.ts';
import { BUYER_VAT_STATUS_SOURCES_CONFIG_KEY } from '../../src/services/buyer-vat-status-source-authority.ts';

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

interface FixtureIdentity {
  readonly principalId: string;
  readonly tenantId: string;
}

const scopeFor = Effect.fnUntraced(function* fixtureScopeFor(
  identity: FixtureIdentity,
  legalEntityId: string,
  tenant: string = identity.tenantId,
) {
  const scope: OperationalScope = {
    authContextRef: `better-auth-session:${yield* nextUuid}`,
    authMethod: 'session',
    correlationId: yield* nextUuid,
    legalEntityId,
    principalId: identity.principalId,
    tenantId: tenant,
  };
  return scope;
});

type CoreTestDatabase = TestDatabaseFromClient<typeof coreRelations>;

const runScoped = <Value, Failure>(
  database: CoreTestDatabase,
  scope: OperationalScope,
  operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure>,
) =>
  database.transaction((transaction) =>
    Effect.gen(function* runTaxOwnerScopedOperation() {
      const scopedTransaction = yield* installOperationalScope(
        transaction,
        scope,
        FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
      );
      return yield* operation(scopedTransaction);
    }),
  );

const operationTime = DateTime.toDateUtc(DateTime.makeUnsafe('2026-02-01T00:00:00.000Z'));
const invocation = (scope: OperationalScope, actionInvocationId: string, at: Date = operationTime) => ({
  actionInvocationId,
  actorPrincipalId: scope.principalId,
  legalEntityId: scope.legalEntityId ?? '',
  operationTime: at,
  tenantId: scope.tenantId,
});

const sendReceipt = Effect.fnUntraced(function* sendReceiptToOwner(
  runtime: CoreTestDatabase,
  scope: OperationalScope,
  id: string,
  payload: typeof ImportBuyerVatStatusPayloadSchema.Encoded,
) {
  const command = yield* Schema.decodeEffect(ImportBuyerVatStatusPayloadSchema)(payload);
  return yield* runScoped(runtime, scope, (transaction) =>
    buyerVatStatusDeclarationsForScope(transaction, scope).importStatus(command, invocation(scope, id)),
  );
});

const cleanup = (admin: TestDatabaseFromClient<typeof taxRelations>, tenantId: string) =>
  admin.transaction((transaction) =>
    Effect.gen(function* cleanupBuyerVatStatusRows() {
      // Append-only triggers reject deletes; replica mode is the test-only escape for owned fixture rows.
      yield* transaction.execute(sql`set local session_replication_role = 'replica'`, 'objects');
      yield* transaction
        .delete(taxBuyerVatStatusDeclarations)
        .where(eq(taxBuyerVatStatusDeclarations.tenantId, tenantId));
    }),
  );

const acquireDatabases = Effect.gen(function* acquireBuyerVatStatusTestDatabases() {
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, taxRelations);
  // Owner services run as the least-privilege runtime role so forced RLS is part of every assertion.
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const identity: FixtureIdentity = { principalId: yield* nextUuid, tenantId: yield* nextUuid };
  yield* cleanup(admin, identity.tenantId);
  yield* Effect.addFinalizer(() => cleanup(admin, identity.tenantId).pipe(Effect.orDie));
  return { adminClient, identity, runtime };
});

/** What a test changes of the default declare payload, in its encoded form. */
interface DeclareOverrides {
  readonly counterpartyRef?: string;
  readonly evidenceNoteRef?: string;
  readonly expectedCurrentRevision?: number;
  readonly status?: 'NON_PAYER' | 'VAT_PAYER';
  readonly validFrom?: string;
  readonly validTo?: string;
  /** Sends a withdrawal instead of a declaration. */
  readonly withdraw?: true;
}

/** The tenant configuration that hands the Selling Legal Entity over to the ERP at `since` (#2395). */
const erpSourceFrom = (since: string, tenantId: string) =>
  ConfigProvider.fromEnvRecord({
    [BUYER_VAT_STATUS_SOURCES_CONFIG_KEY]: JSON.stringify([
      { handovers: [{ since, source: 'ERP_VIA_SYMMY' }], tenantId },
    ]),
  });

const COUNTERPARTY = 'counterparty-1';
const OTHER_COUNTERPARTY = 'counterparty-2';

/** One selling company, exercised through the same owner service the Action uses. */
const seller = Effect.fnUntraced(function* sellerFixture(
  runtime: CoreTestDatabase,
  identity: FixtureIdentity,
  tenant: string = identity.tenantId,
  legalEntityId?: string,
) {
  const companyId = legalEntityId ?? (yield* nextUuid);
  const scope = yield* scopeFor(identity, companyId, tenant);
  const declare = (
    overrides: DeclareOverrides = {},
    options: { readonly actionInvocationId?: string; readonly at?: Date } = {},
  ) =>
    Effect.all({
      decoded: Schema.decodeUnknownEffect(DeclareBuyerVatStatusPayloadSchema)({
        _tag: overrides.withdraw === true ? 'withdraw' : 'declare',
        counterpartyRef: COUNTERPARTY,
        evidenceNoteRef: 'evidence-note-1',
        expectedCurrentRevision: 0,
        status: 'VAT_PAYER',
        validFrom: '2026-02-01T00:00:00.000Z',
        ...overrides,
      }),
      invocationId: options.actionInvocationId === undefined ? nextUuid : Effect.succeed(options.actionInvocationId),
    }).pipe(
      Effect.flatMap(({ decoded, invocationId }) =>
        runScoped(runtime, scope, (transaction) =>
          buyerVatStatusDeclarationsForScope(transaction, scope).declare({
            ...decoded,
            ...invocation(scope, invocationId, options.at),
          }),
        ),
      ),
    );
  const statusAt = (instant: string, counterpartyRef: string = COUNTERPARTY) =>
    runScoped(runtime, scope, (transaction) =>
      buyerVatStatusDeclarationsForScope(transaction, scope).statusAt(counterpartyRef, DateTime.makeUnsafe(instant)),
    );
  const history = (counterpartyRef: string = COUNTERPARTY) =>
    runScoped(runtime, scope, (transaction) =>
      buyerVatStatusDeclarationsForScope(transaction, scope).history(counterpartyRef),
    );
  return { declare, history, legalEntityId: companyId, scope, statusAt };
});

type DeclareOutcome = Effect.Success<ReturnType<Effect.Success<ReturnType<typeof seller>>['declare']>>;
const decodeResult = Schema.decodeUnknownSync(DeclareBuyerVatStatusResultSchema);

/** The typed result of an accepted/rejected declare; a governance conflict or stale basis fails the test. */
const resultOf = (outcome: DeclareOutcome) => {
  if ('kind' in outcome) {
    throw new Error(`Expected a declaration result, got ${outcome.kind}`);
  }
  return decodeResult(outcome.result);
};

const recordedOf = (outcome: DeclareOutcome) =>
  Match.value(resultOf(outcome)).pipe(
    Match.tag('RECORDED', (recorded) => recorded),
    Match.tag('DECLARATION_REJECTED', ({ reason }) => {
      throw new Error(`Expected RECORDED, got DECLARATION_REJECTED(${reason})`);
    }),
    Match.exhaustive,
  );

const rejectionOf = (outcome: DeclareOutcome) =>
  Match.value(resultOf(outcome)).pipe(
    Match.tag('DECLARATION_REJECTED', ({ reason }) => reason),
    Match.tag('RECORDED', () => {
      throw new Error('Expected DECLARATION_REJECTED, got RECORDED');
    }),
    Match.exhaustive,
  );

it.layer(NodeCrypto.layer, { excludeTestServices: true })('buyer VAT status declaration', (suite) => {
  suite.effect('declares, revises and withdraws with a revision history and provenance, and reads the head', () =>
    Effect.scoped(
      Effect.gen(function* revisionHistory() {
        const { identity, runtime } = yield* acquireDatabases;
        const subject = yield* seller(runtime, identity);

        expect(yield* subject.statusAt('2026-03-01T00:00:00.000Z')).toStrictEqual({
          reason: 'NOT_DECLARED',
          state: 'MISSING',
        });
        expect(recordedOf(yield* subject.declare({ status: 'VAT_PAYER' })).revision).toBe(1);
        expect(yield* subject.statusAt('2026-03-01T00:00:00.000Z')).toStrictEqual({
          revision: 1,
          state: 'DECLARED',
          status: 'VAT_PAYER',
        });
        // A revision supersedes the earlier one for the whole of its validity.
        expect(
          recordedOf(
            yield* subject.declare({
              evidenceNoteRef: 'evidence-note-2',
              expectedCurrentRevision: 1,
              status: 'NON_PAYER',
            }),
          ).revision,
        ).toBe(2);
        expect(yield* subject.statusAt('2026-03-01T00:00:00.000Z')).toStrictEqual({
          revision: 2,
          state: 'DECLARED',
          status: 'NON_PAYER',
        });
        expect(recordedOf(yield* subject.declare({ expectedCurrentRevision: 2, withdraw: true })).revision).toBe(3);
        expect(yield* subject.statusAt('2026-03-01T00:00:00.000Z')).toStrictEqual({
          reason: 'WITHDRAWN',
          state: 'MISSING',
        });

        const history = yield* subject.history();
        expect(history.map(({ kind, revision, status }) => [revision, kind, status])).toStrictEqual([
          [1, 'DECLARED', 'VAT_PAYER'],
          [2, 'DECLARED', 'NON_PAYER'],
          [3, 'WITHDRAWN', undefined],
        ]);
        expect(history.map(({ evidenceNoteRef }) => evidenceNoteRef)).toStrictEqual([
          'evidence-note-1',
          'evidence-note-2',
          'evidence-note-1',
        ]);
        expect(history.every(({ declaredBy }) => declaredBy === identity.principalId)).toBe(true);
        expect(history.every(({ recordedAt }) => DateTime.toEpochMillis(recordedAt) === operationTime.getTime())).toBe(
          true,
        );
      }),
    ),
  );

  suite.effect('an expired or not-yet-valid declaration is missing, and the validity is half-open', () =>
    Effect.scoped(
      Effect.gen(function* validity() {
        const { identity, runtime } = yield* acquireDatabases;
        const subject = yield* seller(runtime, identity);
        recordedOf(
          yield* subject.declare({ validFrom: '2026-01-01T00:00:00.000Z', validTo: '2026-06-01T00:00:00.000Z' }),
        );
        expect(yield* subject.statusAt('2025-12-31T23:59:59.999Z')).toStrictEqual({
          reason: 'NOT_YET_VALID',
          state: 'MISSING',
        });
        expect(yield* subject.statusAt('2026-01-01T00:00:00.000Z')).toMatchObject({ state: 'DECLARED' });
        expect(yield* subject.statusAt('2026-05-31T23:59:59.999Z')).toMatchObject({ state: 'DECLARED' });
        expect(yield* subject.statusAt('2026-06-01T00:00:00.000Z')).toStrictEqual({
          reason: 'EXPIRED',
          state: 'MISSING',
        });
      }),
    ),
  );

  suite.effect('another Counterparty, another company and another tenant never see or use the declaration', () =>
    Effect.scoped(
      Effect.gen(function* isolation() {
        const { identity, runtime } = yield* acquireDatabases;
        const subject = yield* seller(runtime, identity);
        recordedOf(yield* subject.declare({}));
        // Another Counterparty of the same company.
        expect(yield* subject.statusAt('2026-03-01T00:00:00.000Z', OTHER_COUNTERPARTY)).toStrictEqual({
          reason: 'NOT_DECLARED',
          state: 'MISSING',
        });
        // Another selling company of the same tenant.
        const sibling = yield* seller(runtime, identity);
        expect(yield* sibling.statusAt('2026-03-01T00:00:00.000Z')).toStrictEqual({
          reason: 'NOT_DECLARED',
          state: 'MISSING',
        });
        expect(yield* sibling.history()).toStrictEqual([]);
        // The same company id under a foreign tenant.
        const foreignIdentity: FixtureIdentity = { principalId: yield* nextUuid, tenantId: yield* nextUuid };
        const foreign = yield* seller(runtime, foreignIdentity, foreignIdentity.tenantId, subject.legalEntityId);
        expect(yield* foreign.statusAt('2026-03-01T00:00:00.000Z')).toStrictEqual({
          reason: 'NOT_DECLARED',
          state: 'MISSING',
        });
        expect(yield* foreign.history()).toStrictEqual([]);
        expect(yield* subject.statusAt('2026-03-01T00:00:00.000Z')).toMatchObject({ revision: 1, state: 'DECLARED' });
      }),
    ),
  );

  suite.effect('replays an Action invocation once and refuses a reused invocation with another intent', () =>
    Effect.scoped(
      Effect.gen(function* replay() {
        const { adminClient, identity, runtime } = yield* acquireDatabases;
        const subject = yield* seller(runtime, identity);
        const invocationId = yield* nextUuid;
        const first = recordedOf(yield* subject.declare({}, { actionInvocationId: invocationId }));
        expect(first.created).toBe(true);
        const replayed = recordedOf(yield* subject.declare({}, { actionInvocationId: invocationId }));
        expect(replayed.created).toBe(false);
        expect(replayed.declarationRef).toStrictEqual(first.declarationRef);
        expect(replayed.revision).toBe(first.revision);
        expect(yield* subject.declare({ status: 'NON_PAYER' }, { actionInvocationId: invocationId })).toStrictEqual({
          conflict: 'IDEMPOTENCY_REUSED',
          kind: 'conflict',
        });
        const rows = yield* adminClient.unsafe(
          'select 1 from tax.tax_buyer_vat_status_declarations where tenant_id = $1 and legal_entity_id = $2',
          [identity.tenantId, subject.legalEntityId],
        );
        expect(rows).toHaveLength(1);
      }),
    ),
  );

  suite.effect(
    'rejects a stale basis, an empty validity, a future start and a withdrawal of nothing, storing nothing',
    () =>
      Effect.scoped(
        Effect.gen(function* rejections() {
          const { adminClient, identity, runtime } = yield* acquireDatabases;
          const subject = yield* seller(runtime, identity);
          expect(
            rejectionOf(
              yield* subject.declare({ validFrom: '2026-02-01T00:00:00.000Z', validTo: '2026-02-01T00:00:00.000Z' }),
            ),
          ).toBe('VALID_TO_NOT_AFTER_VALID_FROM');
          expect(rejectionOf(yield* subject.declare({ validFrom: '2026-02-01T00:00:00.001Z' }))).toBe(
            'VALID_FROM_IN_THE_FUTURE',
          );
          expect(rejectionOf(yield* subject.declare({ expectedCurrentRevision: 0, withdraw: true }))).toBe(
            'NOTHING_TO_WITHDRAW',
          );
          recordedOf(yield* subject.declare({}));
          expect(yield* subject.declare({ expectedCurrentRevision: 0, status: 'NON_PAYER' })).toStrictEqual({
            kind: 'stale_basis',
          });
          recordedOf(yield* subject.declare({ expectedCurrentRevision: 1, withdraw: true }));
          // A withdrawn Counterparty has nothing left to withdraw.
          expect(rejectionOf(yield* subject.declare({ expectedCurrentRevision: 2, withdraw: true }))).toBe(
            'NOTHING_TO_WITHDRAW',
          );
          const rows = yield* adminClient.unsafe(
            'select revision from tax.tax_buyer_vat_status_declarations where tenant_id = $1 order by revision',
            [identity.tenantId],
          );
          expect(rows).toHaveLength(2);
        }),
      ),
  );

  suite.effect(
    'under a tenant-configured ERP source a manual statement is refused, nothing is stored, and the earlier manual declaration answers only before the handover (#2395)',
    () =>
      Effect.scoped(
        Effect.gen(function* erpSource() {
          const { adminClient, identity, runtime } = yield* acquireDatabases;
          const legalEntityId = yield* nextUuid;
          const erpFrom = Effect.provideService(
            ConfigProvider.ConfigProvider,
            erpSourceFrom('2026-02-15T00:00:00.000Z', identity.tenantId),
          );
          const subject = yield* seller(runtime, identity, identity.tenantId, legalEntityId);
          // Declared under manual administration, before the configured handover.
          recordedOf(yield* subject.declare({}).pipe(erpFrom));
          expect(yield* subject.statusAt('2026-02-10T00:00:00.000Z').pipe(erpFrom)).toStrictEqual({
            revision: 1,
            state: 'DECLARED',
            status: 'VAT_PAYER',
          });
          expect(yield* subject.statusAt('2026-03-01T00:00:00.000Z').pipe(erpFrom)).toStrictEqual({
            reason: 'NOT_DELIVERED_BY_SOURCE',
            state: 'MISSING',
          });
          const afterHandover = DateTime.toDateUtc(DateTime.makeUnsafe('2026-03-01T00:00:00.000Z'));
          for (const overrides of [
            { expectedCurrentRevision: 1, status: 'NON_PAYER' },
            { expectedCurrentRevision: 1, withdraw: true },
          ] satisfies readonly DeclareOverrides[]) {
            expect(rejectionOf(yield* subject.declare(overrides, { at: afterHandover }).pipe(erpFrom))).toBe(
              'SOURCE_NOT_AUTHORITATIVE',
            );
          }
          const rows = yield* adminClient.unsafe(
            'select revision from tax.tax_buyer_vat_status_declarations where tenant_id = $1 and legal_entity_id = $2',
            [identity.tenantId, legalEntityId],
          );
          expect(rows).toHaveLength(1);
          expect((yield* subject.history()).map(({ source }) => source)).toStrictEqual(['ONTOS_MANUAL']);
        }),
      ),
  );

  suite.effect('records only the enrolled ERP receipts in order and preserves prior effective status', () =>
    Effect.scoped(
      Effect.gen(function* importHistory() {
        const { identity, runtime } = yield* acquireDatabases;
        const subject = yield* seller(runtime, identity);
        const binding = { issuerId: 'issuer', routeId: 'customers', sourceNamespace: 'abra' };
        const configured = Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            [BUYER_VAT_STATUS_SOURCES_CONFIG_KEY]: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))([
              {
                handovers: [{ ...binding, since: '2026-01-01T00:00:00Z', source: 'ERP_VIA_SYMMY' }],
                tenantId: identity.tenantId,
              },
            ]),
          }),
        );
        const first = {
          ...binding,
          counterpartyRef: COUNTERPARTY,
          observedAt: DateTime.makeUnsafe('2026-01-10T00:00:00Z'),
          sourceEffectId: yield* nextUuid,
          sourceRecordId: 'customer',
          sourceRevision: 'a',
          vatPayer: false,
        };
        const send = (payload: typeof first, id: string) =>
          sendReceipt(runtime, subject.scope, id, { ...payload, observedAt: DateTime.formatIso(payload.observedAt) });
        const actionId = yield* nextUuid;
        expect(yield* send(first, actionId)).toMatchObject({
          result: { _tag: 'DECLARATION_REJECTED', reason: 'SOURCE_NOT_AUTHORITATIVE' },
        });
        expect(yield* send({ ...first, issuerId: 'foreign' }, actionId).pipe(configured)).toMatchObject({
          result: { reason: 'SOURCE_NOT_AUTHORITATIVE' },
        });
        expect(yield* send(first, actionId).pipe(configured)).toMatchObject({
          result: {
            _tag: 'RECORDED',
            created: true,
            revision: 1,
            sourceEffectSettlement: { changed: true, key: first.sourceEffectId },
          },
        });
        expect(yield* send(first, actionId).pipe(configured)).toMatchObject({
          result: { created: false, sourceEffectSettlement: { changed: false, key: first.sourceEffectId } },
        });
        expect(yield* send(first, yield* nextUuid).pipe(configured)).toMatchObject({
          result: { reason: 'DUPLICATE_RECEIPT' },
        });
        const second = {
          ...first,
          observedAt: DateTime.makeUnsafe('2026-01-20T00:00:00Z'),
          sourceEffectId: yield* nextUuid,
          sourceRevision: 'b',
          vatPayer: true,
        };
        expect(yield* send(second, yield* nextUuid).pipe(configured)).toMatchObject({ result: { revision: 2 } });
        expect(
          yield* send({ ...first, sourceEffectId: yield* nextUuid, sourceRevision: 'c' }, yield* nextUuid).pipe(
            configured,
          ),
        ).toMatchObject({ result: { reason: 'STALE_RECEIPT' } });
        expect(yield* subject.statusAt('2026-01-15T00:00:00Z').pipe(configured)).toMatchObject({
          revision: 1,
          status: 'NON_PAYER',
        });
        expect(yield* subject.statusAt('2026-01-20T00:00:00Z').pipe(configured)).toMatchObject({
          revision: 2,
          status: 'VAT_PAYER',
        });
        expect((yield* subject.history()).map((row) => row.source)).toEqual(['ERP_VIA_SYMMY', 'ERP_VIA_SYMMY']);
      }),
    ),
  );

  suite.effect(
    'the table is append-only, forced under row-level security, and refuses a row that contradicts its kind',
    () =>
      Effect.scoped(
        Effect.gen(function* storage() {
          const { adminClient, identity, runtime } = yield* acquireDatabases;
          const subject = yield* seller(runtime, identity);
          recordedOf(yield* subject.declare({}));
          const flags = yield* adminClient.unsafe(
            "select relrowsecurity, relforcerowsecurity from pg_class where oid = 'tax.tax_buyer_vat_status_declarations'::regclass",
            [],
          );
          expect(flags).toStrictEqual([{ relforcerowsecurity: true, relrowsecurity: true }]);
          const update = yield* Effect.exit(
            adminClient.unsafe(
              'update tax.tax_buyer_vat_status_declarations set evidence_note_ref = $1 where tenant_id = $2',
              ['tampered', identity.tenantId],
            ),
          );
          expect(Exit.isFailure(update)).toBe(true);
          const bad = yield* Effect.exit(
            adminClient.unsafe(
              "insert into tax.tax_buyer_vat_status_declarations (legal_entity_id, tenant_id, action_invocation_id, actor_principal_id, counterparty_ref, evidence_note_ref, idempotency_key, intent_fingerprint, kind, recorded_at, revision, status) values ($1, $2, $3, $4, 'c', 'e', $3::text, repeat('a', 64), 'WITHDRAWN', now(), 9, 'VAT_PAYER')",
              [subject.legalEntityId, identity.tenantId, yield* nextUuid, identity.principalId],
            ),
          );
          expect(Exit.isFailure(bad)).toBe(true);
        }),
      ),
  );
});
