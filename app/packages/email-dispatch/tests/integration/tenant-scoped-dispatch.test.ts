// Real PostgreSQL, real migrations, runtime role under FORCE RLS. Needs DATABASE_ADMIN_URL (superuser) and
// DATABASE_URL (ontos_runtime) of any cluster: the test creates its own throwaway database and drops it afterwards.
import { NodeCrypto, NodeFileSystem, NodePath } from '@effect/platform-node';
import { expect, it } from 'effect-rstest';
import { PgClient } from '@effect/sql-pg';
import {
  Config,
  ConfigProvider,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
} from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import type { EmailTransportRuntime } from '../../src/transport-runtime.ts';
import { EmailDeliveryService } from '@app/email-delivery/server';
import type { AkrosOrderInput } from '../../src/dispatcher/contract.ts';
import { dispatchEmailBatchWith } from '../../src/dispatcher/dispatch.ts';
import { listDeliveries } from '../../src/dispatcher/ledger.ts';
import { inDeliveryScope } from '../../src/dispatcher/scope.ts';
import type { DeliveryScope } from '../../src/dispatcher/scope.ts';
import { readRentReminders } from '../../src/dispatcher/sources.ts';

const withDatabase = (url: string, name: string) => {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
};
const migration = Effect.fn('EmailDeliveryTest.migration')(function* readMigration(name: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const migrationPath = yield* path.fromFileUrl(
    new URL(`../../../core-runtime/drizzle/${name}/migration.sql`, import.meta.url),
  );
  const content = yield* fileSystem.readFileString(migrationPath);
  return content.split('--> statement-breakpoint').filter((statement) => statement.trim() !== '');
});

const byCompany = (left: string, right: string) => left.localeCompare(right);

const reminder = (id: string, recipient: string, text: string) => ({
  createdAt: '2026-10-22T06:00:00.000Z',
  deliveryMode: 'EMAIL',
  id,
  invoiceResourceId: `invoice-${id}`,
  recipient,
  text,
});

const issueReminder = Effect.fn('EmailDeliveryTest.issueReminder')(function* issueReminder(
  admin: PgClient.PgClient,
  tenant: string,
  entity: string,
  entry: ReturnType<typeof reminder>,
) {
  if (entry.id !== 'a1-missing') {
    yield* admin`insert into finance_billing.invoices (tenant_id,legal_entity_id,id,direction)
    values (${tenant},${entity},${entry.invoiceResourceId},${entry.id === 'a1-incoming' ? 'INCOMING' : 'OUTGOING'})`;
  }
  yield* admin`insert into finance_billing.reminders (tenant_id,legal_entity_id,id,invoice_resource_id,created_at,delivery_mode,recipient,text)
   values (${tenant},${entity},${entry.id},${entry.invoiceResourceId},${entry.createdAt},${entry.deliveryMode},${entry.recipient},${entry.text})`;
});
/** The same reminder id to the same person in two companies is two e-mails. */
const sharedReminder = (text: string) => reminder('shared', 'spolecna@firma.cz', text);

class DeliveryTestFixture extends Context.Service<
  DeliveryTestFixture,
  {
    readonly admin: PgClient.PgClient;
    readonly scopeA1: DeliveryScope;
    readonly scopeA2: DeliveryScope;
    readonly scopeB: DeliveryScope;
  }
>()('@app/email-dispatch/tests/integration/tenant-scoped-dispatch.test/DeliveryTestFixture') {}

const sent: { readonly recipient: string; readonly subject: string; readonly text: string }[] = [];
const transport: EmailTransportRuntime = {
  kind: 'smtp',
  provider: { configured: true, label: 'recording transport' },
  providerLayer: () =>
    Layer.succeed(EmailDeliveryService, {
      send: (message) =>
        Effect.sync(() => {
          sent.push({ recipient: message.to, subject: message.subject, text: Redacted.value(message.text) });
          return { accepted: true as const, id: `message-${sent.length}` };
        }),
    }),
  testSinkLayer: Option.none(),
};

const DeliveryTestLive = Layer.effectContext(
  Effect.gen(function* makeDeliveryFixture() {
    const crypto = yield* SecureRandom.SecureRandom;
    const database = `email_dispatch_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
    const tenantA = yield* crypto.uuidV4();
    const tenantB = yield* crypto.uuidV4();
    const entityA1 = yield* crypto.uuidV4();
    const entityA2 = yield* crypto.uuidV4();
    const entityB = yield* crypto.uuidV4();
    const scopeA1 = { legalEntityId: entityA1, tenantId: tenantA };
    const scopeA2 = { legalEntityId: entityA2, tenantId: tenantA };
    const scopeB = { legalEntityId: entityB, tenantId: tenantB };
    const adminUrl = yield* Config.Redacted('DATABASE_ADMIN_URL');
    const runtimeUrl = yield* Config.Redacted('DATABASE_URL');
    const server = yield* PgClient.makeClient({ url: adminUrl });
    // Register cleanup immediately after CREATE succeeds, including failed setup paths.
    yield* Effect.acquireRelease(server.unsafe(`create database ${database}`), () =>
      server.unsafe(`drop database if exists ${database} with (force)`).pipe(Effect.orDie),
    );
    yield* server.unsafe(`grant connect on database ${database} to ontos_runtime`);
    const admin = yield* PgClient.makeClient({ url: Redacted.make(withDatabase(Redacted.value(adminUrl), database)) });
    const initialMigration = yield* migration('20261021222824_email-delivery');
    const tenantMigration = yield* migration('20261022052927_email-delivery-tenant-scope');
    const companyKeyMigration = yield* migration('20261116002959_email-delivery-company-key');
    const activationMigration = yield* migration('20261217090000_email-storefront-order-activation');
    const documentMigration = yield* migration('20261218040000_email-erp-document-pdf');
    const reminderMigration = yield* migration('20261226010520_email-reminder-rows');
    const paymentMigration = yield* migration('20261229012441_akros-order-payment-discovery');
    // Minimal owner tables with the same RLS shape as finance-billing's migration.
    yield* Effect.forEach(
      [
        'create schema core',
        'create table core.legal_entities (tenant_id uuid not null, legal_entity_id uuid not null, legal_name text, primary key (tenant_id, legal_entity_id))',
        'create schema demo_merchandise',
        'create table demo_merchandise.catalog_heads (tenant_id uuid not null, legal_entity_id uuid not null, storefront_catalog_settings jsonb not null, primary key (tenant_id,legal_entity_id))',
        'create table demo_merchandise.orders (tenant_id uuid not null, legal_entity_id uuid not null, id text not null, channel text not null, created_at timestamptz not null, document jsonb not null)',
        ...initialMigration,
        ...tenantMigration,
        ...companyKeyMigration,
        ...activationMigration,
        ...documentMigration,
        "update demo_email.settings set value = '2026-10-22T00:00:00.000Z' where key = 'enabled_since'",
      ],
      (statement) => admin.unsafe(statement),
      { discard: true },
    );
    const pending = admin.unsafe(`select delivery_id from demo_email.pending_deliveries(10, null, null)`);
    // On an empty install the function exists before Finance does. On an upgrade the retiring
    // dispatcher may already have sent one reminder while the next is still queued.
    yield* Effect.forEach(reminderMigration, (statement) => admin.unsafe(statement), { discard: true });
    expect(yield* pending).toEqual([]);
    yield* Effect.forEach(documentMigration, (statement) => admin.unsafe(statement), { discard: true });
    yield* admin.unsafe('create schema finance_billing');
    yield* admin.unsafe('create table finance_billing.finance_states(tenant_id uuid,legal_entity_id uuid,state jsonb)');
    const sentBefore = reminder('sent-before', 'before@firma-a.cz', 'Sent before cutover');
    const queued = reminder('a1', 'jana@firma-a.cz', 'A1-only text');
    yield* admin`insert into finance_billing.finance_states values (${tenantA},${entityA1},${admin.json({ reminders: [sentBefore, queued] })})`;
    yield* admin`insert into demo_email.deliveries(tenant_id,legal_entity_id,dedupe_key,source,event,subject_id,recipient,email_subject,status,event_at)
      values (${tenantA},${entityA1},'rent-reminder:sent-before','rent-reminder','REMINDER','sent-before',${sentBefore.recipient},'Before','SENT',${sentBefore.createdAt})`;
    expect(yield* pending).toEqual([{ delivery_id: 'rent-reminder:a1' }]);
    // Apply the new defaulted signature only after exercising the historical reminder cutover.
    yield* Effect.forEach([...reminderMigration, ...paymentMigration], (statement) => admin.unsafe(statement), {
      discard: true,
    });
    expect(yield* pending).toEqual([]);
    yield* Effect.forEach(
      [
        'create table finance_billing.invoices (tenant_id uuid not null, legal_entity_id uuid not null, id text not null, direction text not null, number text, primary key (tenant_id, legal_entity_id,id))',
        'create table finance_billing.reminders (tenant_id uuid not null, legal_entity_id uuid not null, id text not null, invoice_resource_id text not null, created_at text not null, delivery_mode text not null, recipient text not null, text text not null, primary key (tenant_id,legal_entity_id,id))',
        ...['finance_states', 'invoices', 'reminders'].flatMap((table) => [
          `alter table finance_billing.${table} enable row level security`,
          `alter table finance_billing.${table} force row level security`,
          `create policy finance_billing_scope_select on finance_billing.${table} for select to ontos_runtime
       using (tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid
         and legal_entity_id = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid)`,
        ]),
        'alter table demo_merchandise.orders enable row level security',
        'alter table demo_merchandise.orders force row level security',
        `create policy demo_merchandise_scope_select on demo_merchandise.orders for select to ontos_runtime
       using (tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid
         and legal_entity_id = nullif(current_setting('ontos.legal_entity_id', true), '')::uuid)`,
        'grant usage on schema core, demo_merchandise, finance_billing to ontos_runtime',
        'grant select on all tables in schema core, demo_merchandise, finance_billing to ontos_runtime',
      ],
      (statement) => admin.unsafe(statement),
      { discard: true },
    );
    yield* issueReminder(admin, tenantA, entityA1, sentBefore);
    yield* issueReminder(admin, tenantA, entityA1, queued);
    expect(yield* pending).toEqual([{ delivery_id: 'rent-reminder:a1' }]);
    yield* Effect.forEach(
      [
        [
          tenantA,
          entityA1,
          'Firma A1 s.r.o.',
          [
            reminder('a1-incoming', 'supplier@firma-a.cz', 'Never send a supplier payment demand'),
            reminder('a1-missing', 'missing@firma-a.cz', 'Never send without current invoice evidence'),
            reminder('a1-seeded', 'ucetni@demo.ontos', 'A1 seeded'),
          ],
        ],
        [
          tenantA,
          entityA2,
          'Firma A2 s.r.o.',
          // B issues a reminder with the same id to the same person only after A2's is settled (see below).
          [reminder('a2', 'eva@firma-a2.cz', 'A2-only text'), sharedReminder('A2 shared text')],
        ],
        [tenantB, entityB, 'Firma B a.s.', [reminder('b', 'petr@firma-b.cz', 'B-only text')]],
      ] as const,
      ([tenant, entity, name, reminders]) =>
        Effect.gen(function* seedCompany() {
          yield* admin.unsafe('insert into core.legal_entities values ($1, $2, $3)', [tenant, entity, name]);
          for (const entry of reminders) {
            yield* issueReminder(admin, tenant, entity, entry);
          }
        }),
      { discard: true },
    );
    const runtime = yield* PgClient.makeClient({
      url: Redacted.make(withDatabase(Redacted.value(runtimeUrl), database)),
    });
    return Context.make(PgClient.PgClient, runtime).pipe(
      Context.add(DeliveryTestFixture, { admin, scopeA1, scopeA2, scopeB }),
    );
  }),
).pipe(
  Layer.provide(Reactivity.layer),
  Layer.provideMerge(
    Layer.mergeAll(NodeCrypto.layerSecureRandom, Digest.layerWebCrypto, NodeFileSystem.layer, NodePath.layer),
  ),
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
);

it.layer(DeliveryTestLive, { excludeTestServices: true })('per-tenant dispatch under RLS', (test) => {
  test.effect('the runtime role sees no tenant rows without a scope', () =>
    Effect.gen(function* verifyTenantDispatch() {
      const sql = yield* PgClient.PgClient;
      const counts = yield* sql<{ readonly deliveries: number; readonly reminders: number }>`
        select (select count(*)::int from finance_billing.reminders) as reminders,
          (select count(*)::int from demo_email.deliveries) as deliveries`;
      expect(counts).toEqual([{ deliveries: 0, reminders: 0 }]);
    }),
  );

  test.effect('the cross-tenant listing returns ids and scopes only', () =>
    Effect.gen(function* verifyTenantDispatch() {
      const sql = yield* PgClient.PgClient;
      const crypto = yield* SecureRandom.SecureRandom;
      const workerTenantId = yield* crypto.uuidV4();
      const workerEntityId = yield* crypto.uuidV4();
      const rows = yield* sql<{
        readonly delivery_id: string;
        readonly legal_entity_id: string;
        readonly tenant_id: string;
      }>`select * from demo_email.pending_deliveries(10, ${workerTenantId}::uuid, ${workerEntityId}::uuid)`;
      expect(rows.map((row) => Object.keys(row).toSorted((left, right) => left.localeCompare(right)))).toEqual(
        Array.from({ length: 7 }, () => ['delivery_id', 'legal_entity_id', 'tenant_id']),
      );
      expect(rows.map((row) => row.delivery_id).toSorted((left, right) => left.localeCompare(right))).toEqual([
        'rent-reminder:a1',
        'rent-reminder:a1-incoming',
        'rent-reminder:a1-missing',
        'rent-reminder:a1-seeded',
        'rent-reminder:a2',
        'rent-reminder:b',
        'rent-reminder:shared',
      ]);
    }),
  );

  test.effect('the retiring dispatcher finds only pre-cutover content and leaves newer ids for the next process', () =>
    Effect.gen(function* oldReader() {
      const { scopeA1 } = yield* DeliveryTestFixture;
      const sql = yield* PgClient.PgClient;
      const ids = yield* inDeliveryScope(
        scopeA1,
        sql`select r->>'id' as id
        from finance_billing.finance_states s, jsonb_array_elements(s.state->'reminders') r
        where r->>'id' in ('a1','a1-incoming')`,
      );
      expect(ids).toEqual([{ id: 'a1' }]);
      expect(
        yield* sql`select delivery_id from demo_email.pending_deliveries(10,null,null)
        where delivery_id in ('rent-reminder:a1','rent-reminder:a1-incoming') order by delivery_id`,
      ).toEqual([{ delivery_id: 'rent-reminder:a1' }, { delivery_id: 'rent-reminder:a1-incoming' }]);
    }),
  );

  test.effect("rows of tenant A are never read in tenant B's context, nor across legal entities", () =>
    Effect.gen(function* verifyTenantDispatch() {
      const { scopeA1, scopeA2, scopeB } = yield* DeliveryTestFixture;
      const ids = ['a1', 'a2', 'b'];
      // Even when B's context asks for A's ids with A's own predicates, RLS returns nothing of A.
      expect(yield* inDeliveryScope(scopeB, readRentReminders(scopeA1, ids))).toEqual([]);
      expect(yield* inDeliveryScope(scopeA2, readRentReminders(scopeA1, ids))).toEqual([]);
      const inB = yield* inDeliveryScope(scopeB, readRentReminders(scopeB, ids));
      expect(inB.map((row) => [row.tenantId, row.reminder.id])).toEqual([[scopeB.tenantId, 'b']]);
    }),
  );

  test.effect('the scoped source reads the current invoice direction, including missing invoice evidence', () =>
    Effect.gen(function* currentInvoiceDirection() {
      const { scopeA1 } = yield* DeliveryTestFixture;
      const rows = yield* inDeliveryScope(scopeA1, readRentReminders(scopeA1, ['a1', 'a1-incoming', 'a1-missing']));
      expect(rows.map((row) => [row.reminder.id, row.invoiceDirection])).toEqual([
        ['a1', 'OUTGOING'],
        ['a1-incoming', 'INCOMING'],
        ['a1-missing', null],
      ]);
    }),
  );

  test.effect('each scope sends its own content, seeded addresses are SKIPPED, and nothing is sent twice', () =>
    Effect.gen(function* verifyTenantDispatch() {
      const { admin, scopeA1, scopeA2, scopeB } = yield* DeliveryTestFixture;
      const result = yield* dispatchEmailBatchWith(transport, {});
      expect(result).toEqual({ configured: true, processed: 7, skipped: 3 });
      expect(sent.map((email) => email.recipient).toSorted((left, right) => left.localeCompare(right))).toEqual([
        'eva@firma-a2.cz',
        'jana@firma-a.cz',
        'petr@firma-b.cz',
        'spolecna@firma.cz',
      ]);
      for (const [recipient, own] of [
        ['jana@firma-a.cz', 'A1-only text'],
        ['eva@firma-a2.cz', 'A2-only text'],
        ['petr@firma-b.cz', 'B-only text'],
      ] as const) {
        const email = sent.find((candidate) => candidate.recipient === recipient);
        expect(email?.text.startsWith(own)).toBe(true);
        expect(['A1-only', 'A2-only', 'B-only'].filter((marker) => email?.text.includes(marker) === true)).toHaveLength(
          1,
        );
      }
      const ledger = yield* admin.unsafe<{
        dedupe_key: string;
        legal_entity_id: string;
        status: string;
        tenant_id: string;
      }>(
        "select dedupe_key, tenant_id::text, legal_entity_id::text, status from demo_email.deliveries where dedupe_key <> 'rent-reminder:shared' order by dedupe_key",
      );
      const shared = yield* admin.unsafe<{ readonly legal_entity_id: string; readonly status: string }>(
        "select legal_entity_id::text, status from demo_email.deliveries where dedupe_key = 'rent-reminder:shared'",
      );
      expect(shared.map((row) => `${row.legal_entity_id}:${row.status}`)).toEqual([`${scopeA2.legalEntityId}:SENT`]);
      expect(ledger).toEqual([
        {
          dedupe_key: 'rent-reminder:a1',
          legal_entity_id: scopeA1.legalEntityId,
          status: 'SENT',
          tenant_id: scopeA1.tenantId,
        },
        {
          dedupe_key: 'rent-reminder:a1-incoming',
          legal_entity_id: scopeA1.legalEntityId,
          status: 'SKIPPED',
          tenant_id: scopeA1.tenantId,
        },
        {
          dedupe_key: 'rent-reminder:a1-missing',
          legal_entity_id: scopeA1.legalEntityId,
          status: 'SKIPPED',
          tenant_id: scopeA1.tenantId,
        },
        {
          dedupe_key: 'rent-reminder:a1-seeded',
          legal_entity_id: scopeA1.legalEntityId,
          status: 'SKIPPED',
          tenant_id: scopeA1.tenantId,
        },
        {
          dedupe_key: 'rent-reminder:a2',
          legal_entity_id: scopeA2.legalEntityId,
          status: 'SENT',
          tenant_id: scopeA1.tenantId,
        },
        {
          dedupe_key: 'rent-reminder:b',
          legal_entity_id: scopeB.legalEntityId,
          status: 'SENT',
          tenant_id: scopeB.tenantId,
        },
        {
          dedupe_key: 'rent-reminder:sent-before',
          legal_entity_id: scopeA1.legalEntityId,
          status: 'SENT',
          tenant_id: scopeA1.tenantId,
        },
      ]);
      const skipped = yield* admin.unsafe<{ readonly dedupe_key: string; readonly error_tag: string }>(
        "select dedupe_key, error_tag from demo_email.deliveries where error_tag like 'reminder_invoice_%' order by dedupe_key",
      );
      expect(skipped).toEqual([
        { dedupe_key: 'rent-reminder:a1-incoming', error_tag: 'reminder_invoice_not_outgoing' },
        { dedupe_key: 'rent-reminder:a1-missing', error_tag: 'reminder_invoice_missing' },
      ]);
      expect(yield* dispatchEmailBatchWith(transport, {})).toEqual({
        configured: true,
        processed: 0,
        skipped: 0,
      });
      expect(sent).toHaveLength(4);
    }),
  );

  test.effect("a key already settled in another company does not hide this company's e-mail", () =>
    Effect.gen(function* settledKeyInAnotherCompany() {
      const { admin, scopeA2, scopeB } = yield* DeliveryTestFixture;
      const sql = yield* PgClient.PgClient;
      const crypto = yield* SecureRandom.SecureRandom;
      const settled = yield* admin.unsafe<{ readonly legal_entity_id: string; readonly status: string }>(
        "select legal_entity_id::text, status from demo_email.deliveries where dedupe_key = 'rent-reminder:shared'",
      );
      expect(settled).toEqual([{ legal_entity_id: scopeA2.legalEntityId, status: 'SENT' }]);
      // Only now does company B issue a reminder under the key A2 has already settled.
      yield* issueReminder(admin, scopeB.tenantId, scopeB.legalEntityId, sharedReminder('B shared text'));
      const due = yield* sql<{
        readonly delivery_id: string;
        readonly legal_entity_id: string;
        readonly tenant_id: string;
      }>`select * from demo_email.pending_deliveries(10, ${yield* crypto.uuidV4()}::uuid, ${yield* crypto.uuidV4()}::uuid)`;
      expect(due).toEqual([
        { delivery_id: 'rent-reminder:shared', legal_entity_id: scopeB.legalEntityId, tenant_id: scopeB.tenantId },
      ]);
      expect(yield* dispatchEmailBatchWith(transport, {})).toEqual({ configured: true, processed: 1, skipped: 0 });
      expect(sent).toHaveLength(5);
      // B's e-mail is sent once with B's content; A2's is not sent again.
      expect(
        sent
          .filter((email) => email.recipient === 'spolecna@firma.cz')
          .map((email) => email.text.split('\n')[0] ?? '')
          .toSorted(byCompany),
      ).toEqual(['A2 shared text', 'B shared text']);
      const ledger = yield* admin.unsafe<{ readonly legal_entity_id: string; readonly status: string }>(
        "select legal_entity_id::text, status from demo_email.deliveries where dedupe_key = 'rent-reminder:shared'",
      );
      expect(ledger.map((row) => `${row.legal_entity_id}:${row.status}`).toSorted(byCompany)).toEqual(
        [`${scopeA2.legalEntityId}:SENT`, `${scopeB.legalEntityId}:SENT`].toSorted(byCompany),
      );
      expect(yield* dispatchEmailBatchWith(transport, {})).toEqual({ configured: true, processed: 0, skipped: 0 });
      expect(sent).toHaveLength(5);
    }),
  );

  test.effect("company receipts show only the company's own ledger rows", () =>
    Effect.gen(function* verifyTenantDispatch() {
      const { admin, scopeB } = yield* DeliveryTestFixture;
      const crypto = yield* SecureRandom.SecureRandom;
      const principalId = yield* crypto.uuidV4();
      const receipts = yield* listDeliveries({
        scope: { kind: 'company', principalId, ...scopeB },
        source: 'rent-reminder',
        subjectIds: ['a1', 'a2', 'b'],
        subjectNumbers: [],
      });
      // B's `shared` row (and every other row whose invoice number is unknown) is not one of the requested subjects.
      expect(receipts.deliveries.map((receipt) => [receipt.subjectId, receipt.status])).toEqual([['b', 'SENT']]);
      // Asked for the subject both companies use, B sees exactly its own row, never A2's.
      const shared = yield* listDeliveries({
        scope: { kind: 'company', principalId, ...scopeB },
        source: 'rent-reminder',
        subjectIds: ['shared'],
        subjectNumbers: [],
      });
      expect(shared.deliveries.map((receipt) => [receipt.subjectId, receipt.status])).toEqual([['shared', 'SENT']]);
      const [own] = yield* admin.unsafe<{ readonly created_at: string }>(
        `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
         from demo_email.deliveries where dedupe_key = 'rent-reminder:shared' and legal_entity_id = $1`,
        [scopeB.legalEntityId],
      );
      expect(shared.deliveries.map((receipt) => receipt.createdAt)).toEqual([own?.created_at]);
    }),
  );
});

/** A storefront order of the configured AKROS storefront company, as the merchandise module stores it. */
const storefrontOrder = (id: string, number: string, createdAt: string): AkrosOrderInput => ({
  channel: 'STOREFRONT',
  contact: { email: 'kupujici@firma-b.cz', name: 'Kupující B' },
  createdAt,
  id,
  lines: [{ productName: 'Šroub M6', quantity: 10, sku: 'M6', unitPriceMinor: 500, vatRate: 21 }],
  number,
  status: 'NEW',
  storefrontAppId: 'akros-storefront',
  totalMinor: 5000,
  totalVatMinor: 868,
  updatedAt: createdAt,
});

it.layer(DeliveryTestLive, { excludeTestServices: true })(
  'storefront order e-mails of the configured company',
  (test) => {
    test.effect(
      'start when the company is first served, never for its earlier orders, and buyers read them there',
      () =>
        Effect.gen(function* configuredStorefrontCompany() {
          const { admin, scopeA1, scopeB } = yield* DeliveryTestFixture;
          const insertOrder = Effect.fn('insertOrder')(function* insertOrder(order: AkrosOrderInput) {
            yield* admin.unsafe('insert into demo_merchandise.orders values ($1, $2, $3, $4, $5, $6::jsonb)', [
              scopeB.tenantId,
              scopeB.legalEntityId,
              order.id,
              'STOREFRONT',
              order.createdAt,
              yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(order),
            ]);
          });
          // Taken after the ledger began (enabled_since), but before this deployment served the company.
          yield* admin`insert into demo_merchandise.catalog_heads values (${scopeB.tenantId}, ${scopeB.legalEntityId}, '{}'::jsonb)`;
          yield* insertOrder(storefrontOrder('earlier', 'OBJ-EARLIER', '2026-10-22T06:00:00.000Z'));
          const environment = {
            AKROS_CUSTOMER_ORDER_EMAIL_STOREFRONT_URL: 'https://akros.example.test',
            ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: scopeB.legalEntityId,
          };
          const before = sent.length;
          yield* dispatchEmailBatchWith(transport, environment);
          const [activation] = yield* admin.unsafe<{ readonly value: string }>(
            'select value from demo_email.settings where key = $1',
            [`storefront_orders_since:${scopeB.legalEntityId}`],
          );
          const since = activation?.value ?? '';
          const served = DateTime.makeUnsafe(since);
          expect(DateTime.isGreaterThan(served, DateTime.makeUnsafe('2026-10-22T06:00:00.000Z'))).toBe(true);
          const later = served.pipe(DateTime.add({ seconds: 1 }), DateTime.formatIso);
          const payment = {
            method: 'ONLINE_GATEWAY',
            provider: 'COMGATE',
            providerRef: 'CG-1',
            status: 'PAID',
          } as const;
          yield* insertOrder({ ...storefrontOrder('later', 'OBJ-LATER', later), payment });
          yield* dispatchEmailBatchWith(transport, environment);
          // A later tick never moves the instant the company was first served.
          yield* dispatchEmailBatchWith(transport, environment);
          expect(
            yield* admin.unsafe<{ readonly value: string }>('select value from demo_email.settings where key = $1', [
              `storefront_orders_since:${scopeB.legalEntityId}`,
            ]),
          ).toEqual([{ value: since }]);
          const ordersSent = sent.slice(before).filter((email) => email.recipient === 'kupujici@firma-b.cz');
          expect(ordersSent).toHaveLength(1);
          expect(ordersSent[0]?.subject).toContain('OBJ-LATER');

          const buyer = (subjectNumber: string, legalEntityId = scopeB.legalEntityId) =>
            listDeliveries({
              scope: { kind: 'buyer', legalEntityId, recipient: 'Kupujici@firma-b.cz' },
              source: 'akros-order',
              subjectIds: [],
              subjectNumbers: [subjectNumber],
            });
          const received = yield* buyer('OBJ-LATER');
          expect(received.orderEmailsSince).toBe(since);
          expect(received.deliveries.map((receipt) => [receipt.event, receipt.status, receipt.reason])).toEqual([
            ['ORDER_CREATED', 'SENT', null],
          ]);
          expect(yield* buyer('OBJ-EARLIER')).toEqual({ deliveries: [], orderEmailsSince: since });
          // Another company, or one that does not exist, is a definite empty answer for the buyer.
          expect(yield* buyer('OBJ-LATER', scopeA1.legalEntityId)).toEqual({ deliveries: [], orderEmailsSince: null });
          expect(yield* buyer('OBJ-LATER', '00000000-0000-4000-8000-000000000000')).toEqual({
            deliveries: [],
            orderEmailsSince: null,
          });

          // Staff see why a delivery failed, as a category.
          yield* admin.unsafe(
            "update demo_email.deliveries set status = 'FAILED', error_tag = 'EmailDeliveryRejected' where dedupe_key = $1",
            ['akros-order:later:ORDER_CREATED'],
          );
          const principalId = '72000000-0000-4000-8000-000000000001';
          const staff = yield* listDeliveries({
            scope: { kind: 'company', principalId, ...scopeB },
            source: 'akros-order',
            subjectIds: ['later'],
            subjectNumbers: [],
          });
          expect(staff.deliveries.map((receipt) => [receipt.status, receipt.reason])).toEqual([
            ['FAILED', 'provider_rejected'],
          ]);
          expect(staff.orderEmailsSince).toBe(since);
          // A company the dispatcher does not serve tells its staff so instead of "nothing sent yet".
          const unserved = yield* listDeliveries({
            scope: { kind: 'company', principalId, ...scopeA1 },
            source: 'akros-order',
            subjectIds: ['later'],
            subjectNumbers: [],
          });
          expect(unserved).toEqual({ deliveries: [], orderEmailsSince: null });

          const paymentsSince = served.pipe(DateTime.add({ seconds: 2 }), DateTime.formatIso);
          const paymentsKey = `akros_payments_since:${scopeB.legalEntityId}`;
          yield* admin`insert into demo_email.settings (key, value) values (${paymentsKey}, ${paymentsSince})`;
          yield* insertOrder({ ...storefrontOrder('before', 'OBJ-BEFORE', later), payment });
          yield* insertOrder({ ...storefrontOrder('after', 'OBJ-AFTER', paymentsSince), payment });
          yield* insertOrder({
            ...storefrontOrder('mock', 'OBJ-MOCK', paymentsSince),
            payment: { ...payment, provider: 'MOCK_HOSTED' },
          });
          yield* dispatchEmailBatchWith(transport, environment);
          yield* admin`update demo_merchandise.catalog_heads set storefront_catalog_settings = '{"akros-storefront":{"orderEmails":["PAYMENT_CONFIRMED"]}}'::jsonb`;
          yield* insertOrder({ ...storefrontOrder('enabled', 'OBJ-ENABLED', paymentsSince), payment });
          yield* dispatchEmailBatchWith(transport, environment);
          expect(
            yield* admin`select dedupe_key, status from demo_email.deliveries where event = 'PAYMENT_CONFIRMED' order by dedupe_key`,
          ).toEqual([
            { dedupe_key: 'akros-order:after:PAYMENT_CONFIRMED', status: 'SKIPPED' },
            { dedupe_key: 'akros-order:enabled:PAYMENT_CONFIRMED', status: 'SENT' },
          ]);
          expect((yield* buyer('OBJ-ENABLED')).deliveries.map((row) => row.event)).toEqual(['PAYMENT_CONFIRMED']);
          expect((yield* buyer('OBJ-AFTER')).deliveries.map((row) => row.event)).toEqual(['ORDER_CREATED']);
          yield* admin`update demo_merchandise.catalog_heads set storefront_catalog_settings = '{"akros-storefront":{"orderEmails":[]}}'::jsonb`;
          yield* insertOrder(storefrontOrder('off', 'OBJ-OFF', paymentsSince));
          expect(yield* dispatchEmailBatchWith(transport, environment)).toMatchObject({ processed: 1, skipped: 1 });
          yield* admin`update demo_merchandise.catalog_heads set storefront_catalog_settings = '{}'::jsonb`;
          expect(yield* dispatchEmailBatchWith(transport, environment)).toMatchObject({ processed: 0 });
        }),
    );
  },
);
