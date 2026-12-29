// Exercise the real chain, not a reconstruction of its DDL. Each test owns a disposable database.
import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { FinanceStateSchema } from '../../shared/apis/records.ts';
import { billingMigration, completeCompany, statements, storedCompanies } from '../support/billing-rows-fixtures.ts';

const prior = [
  '20261006082035_needy_grey_gargoyle',
  '20261012235456_finance-worker-routines',
  '20261019233755_finance-document-contents',
  '20261112010615_vat-classification',
  '20261116003317_imported-payment-records',
  '20261212130226_finance-staff-indexed-revision',
  '20261212181003_finance-drop-staff-indexed-revision',
];
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const company = completeCompany();
const ids = [company.tenantId, company.legalEntityId];
const setup = Effect.fn('BillingRows.setup')(function* setup() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const crypto = yield* SecureRandom.SecureRandom;
  const database = `billing_rows_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  const reactivity = yield* Reactivity.make;
  const server = yield* PgClient.makeClient({ url: Redacted.make(connections.admin.connectionString) }).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
  );
  yield* Effect.acquireRelease(server.unsafe(`create database ${database}`), () =>
    server.unsafe(`drop database ${database} with (force)`).pipe(Effect.orDie),
  );
  const url = new URL(connections.admin.connectionString);
  url.pathname = `/${database}`;
  const admin = yield* PgClient.make({ url: Redacted.make(url.href) }).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
  );
  const apply = (sql: readonly string[]) => Effect.forEach(sql, (stmt) => admin.unsafe(stmt), { discard: true });
  for (const name of prior) {
    yield* admin.withTransaction(apply(yield* statements(name)));
  }
  yield* admin.unsafe('grant usage on schema finance_billing to ontos_runtime, assortment_worker');
  yield* admin.unsafe(
    'grant select,insert,update,delete,truncate on finance_billing.finance_states to ontos_runtime, assortment_worker',
  );
  for (const { legalEntityId, revision, state, tenantId } of storedCompanies()) {
    yield* admin.unsafe(
      `insert into finance_billing.finance_states (tenant_id,legal_entity_id,revision,state) values ($1,$2,$3,$4::jsonb)`,
      [tenantId, legalEntityId, revision, yield* json(state)],
    );
  }
  yield* admin.unsafe(
    `insert into finance_billing.finance_document_contents(tenant_id,legal_entity_id,document_id,content_base64,mime_type) values ($1,$2,'doc','YWJj','application/pdf')`,
    ids,
  );
  const original = admin.unsafe<{ state: string }>(
    `select tenant_id,legal_entity_id,revision,updated_at::text,state::text from finance_billing.finance_states order by 1,2`,
  );
  const move = apply(yield* statements(billingMigration));
  return { admin, move, original };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom), { excludeTestServices: true })(
  'Billing records migration',
  (suite) => {
    suite.effect('round trips every company, retires both write paths and allocates only committed numbers', () =>
      Effect.scoped(
        Effect.gen(function* roundTrip() {
          const { admin, move, original } = yield* setup();
          const before = yield* original;
          expect(before).toHaveLength(storedCompanies().length);
          for (const row of before) {
            yield* Schema.decodeEffect(Schema.fromJsonString(FinanceStateSchema))(row.state);
          }
          yield* admin.withTransaction(move);
          const restored = yield* admin.unsafe<{
            state: string;
          }>(`select l.tenant_id,l.legal_entity_id,r.revision,l.updated_at::text,r.state::text
      from finance_billing.ledger_revisions l cross join lateral finance_billing.read_records(l.tenant_id,l.legal_entity_id) r order by 1,2`);
          expect(restored).toEqual(before);
          for (const row of restored) {
            yield* Schema.decodeEffect(Schema.fromJsonString(FinanceStateSchema))(row.state);
          }
          expect(yield* admin.unsafe(`select content_base64 from finance_billing.finance_document_contents`)).toEqual([
            { content_base64: 'YWJj' },
          ]);
          expect(
            yield* admin.unsafe(`select rolname from pg_roles where rolname in ('ontos_runtime','assortment_worker') and
      (has_any_column_privilege(oid,'finance_billing.finance_states','INSERT,UPDATE') or has_table_privilege(oid,'finance_billing.finance_states','DELETE,TRUNCATE'))`),
          ).toEqual([]);
          expect(
            yield* admin.unsafe(
              `select polcmd from pg_policy where polrelid='finance_billing.finance_states'::regclass`,
            ),
          ).toEqual([{ polcmd: 'r' }]);
          expect(
            yield* admin.unsafe(
              `select to_regprocedure('finance_billing.save_finance_state_for_worker(uuid,uuid,integer,jsonb)') as writer`,
            ),
          ).toEqual([{ writer: null }]);
          const scoped = <A, E>(query: Effect.Effect<A, E>) =>
            admin.withTransaction(
              Effect.gen(function* asRuntime() {
                yield* admin.unsafe('set local role ontos_runtime');
                yield* admin.unsafe(
                  `select set_config('ontos.tenant_id',$1,true),set_config('ontos.legal_entity_id',$2,true)`,
                  ids,
                );
                return yield* query;
              }),
            );
          expect(yield* scoped(admin.unsafe('select revision from finance_billing.finance_states'))).toEqual([
            { revision: company.revision },
          ]);
          expect(
            Exit.isFailure(
              yield* admin.unsafe('update finance_billing.finance_states set revision=0').pipe(scoped, Effect.exit),
            ),
          ).toBe(true);
          const [source] = company.state.invoices;
          if (source === undefined) {
            return yield* Effect.die('Missing invoice fixture');
          }
          const issue = Effect.fn('BillingRows.issue')(function* issue(
            resourceId: string,
            number: string,
            revision: number,
          ) {
            const invoice = { ...source, number, ref: { ...source.ref, resourceId } };
            return yield* admin.unsafe(`select revision from finance_billing.commit_records($1,$2,$3,$4::jsonb)`, [
              ...ids,
              revision,
              yield* json({ put: { invoices: [invoice] }, remove: {} }),
            ]);
          });
          const { revision: initial } = company;
          expect(yield* scoped(issue('skip', 'FV-2026-0005', initial))).toEqual([]);
          const rollback = yield* scoped(
            issue('rolled-back', 'FV-2026-0004', initial).pipe(
              Effect.flatMap((rows) => {
                expect(rows).toEqual([{ revision: initial + 1 }]);
                return Effect.fail('abort');
              }),
            ),
          ).pipe(Effect.flip);
          expect(rollback).toBe('abort');
          const attempts = yield* Effect.all(
            ['a', 'b'].map((id) => scoped(issue(id, 'FV-2026-0004', initial))),
            { concurrency: 2 },
          );
          expect(attempts.flat()).toEqual([{ revision: initial + 1 }]);
          expect(yield* scoped(issue('next', 'FV-2026-0005', initial + 1))).toEqual([{ revision: initial + 2 }]);
          expect(
            yield* scoped(
              admin.unsafe('select number from finance_billing.invoices where number is not null order by number'),
            ),
          ).toEqual(['0001', '0003', '0004', '0005'].map((n) => ({ number: `FV-2026-${n}` })));
          // Paying or annotating the header must not touch the rows of an unchanged line or sibling invoice.
          const unchanged = scoped(
            admin.unsafe(`select 'line' as kind,ctid::text from finance_billing.invoice_lines where invoice_id='rec-1'
            union all select 'sibling',ctid::text from finance_billing.invoices where id='rec-2' order by 1,2`),
          );
          const untouched = yield* unchanged;
          expect(untouched).toHaveLength(3);
          const annotated = { ...source, note: 'Verified' };
          expect(
            yield* scoped(
              admin.unsafe('select revision from finance_billing.commit_records($1,$2,$3,$4::jsonb)', [
                ...ids,
                initial + 2,
                yield* json({ put: { invoices: [annotated] }, remove: {} }),
              ]),
            ),
          ).toEqual([{ revision: initial + 3 }]);
          expect(yield* unchanged).toEqual(untouched);
          expect(
            yield* scoped(
              admin.unsafe(
                `select state#>>'{invoices,0,note}' as note from finance_billing.read_records($1,$2,array['invoices'],'rec-1')`,
                ids,
              ),
            ),
          ).toEqual([{ note: 'Verified' }]);
          expect(yield* original).toEqual(before);
          return yield* Effect.void;
        }),
      ),
    );
    suite.effect(
      'an unsupported field, duplicate identity, invalid value or foreign reference aborts the whole move',
      () =>
        Effect.scoped(
          Effect.gen(function* refusal() {
            const { admin, move, original } = yield* setup();
            const before = yield* original;
            for (const expression of [
              `state || '{"unreadField":false}'::jsonb`,
              `jsonb_set(state,'{invoices,1,ref}',state#>'{invoices,0,ref}')`,
              `jsonb_set(state,'{invoices,0,paidMinor}','1.5')`,
              `jsonb_set(state,'{invoices,0,counterpartyRef,tenantId}','"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"')`,
              `jsonb_set(state,'{invoices,0,lines,0,discount,value}','-1')`,
            ]) {
              const result = yield* Effect.exit(
                admin.withTransaction(
                  Effect.gen(function* badRow() {
                    yield* admin.unsafe(
                      `update finance_billing.finance_states set state=${expression} where tenant_id=$1 and legal_entity_id=$2`,
                      ids,
                    );
                    yield* move;
                  }),
                ),
              );
              expect(Exit.isFailure(result), expression).toBe(true);
              expect(yield* original).toEqual(before);
              expect(
                yield* admin.unsafe(
                  `select to_regclass('finance_billing.ledger_revisions') as migrated,has_table_privilege('ontos_runtime','finance_billing.finance_states','UPDATE') as writable`,
                ),
              ).toEqual([{ migrated: null, writable: true }]);
            }
          }),
        ),
    );
  },
);
