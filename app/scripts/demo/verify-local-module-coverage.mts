/** Read-only proof of the reference owners and original fixtures in a running local sales demo. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Config, Console, DateTime, Effect, FileSystem, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import type { SqlError } from 'effect/sql/SqlError';
import {
  checkActiveApplicationCompositionSnapshot,
  requireLiveActiveApplicationCompositionLease,
} from '@app/core-runtime/modules/active-application-composition';
import { loadAdministrativeDatabaseConnection } from '../../packages/core-runtime/src/db/config.ts';
import { decodeActiveApplicationCompositionSnapshot } from '../active-application-composition.mts';
import { CLIENT_SEEDS } from '../../verticals/crm/scripts/seed/clients.mts';
import { salesDemoCustomers } from './data/sales-customers.mts';
import {
  crmDemoLegalEntityId,
  demoId,
  demoLegalEntityId,
  demoTenantId,
  rentalDemoLegalEntityId,
} from './fixture-ids.mts';
import { opportunities } from './sales-plan.mts';

const app = fileURLToPath(new URL('../..', import.meta.url));
const loopback = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const topology = Schema.fromJsonString(
  Schema.Struct({ verticals: Schema.NonEmptyArray(Schema.Struct({ id: Schema.String, path: Schema.String })) }),
);
class CoverageFailure extends Schema.TaggedError<CoverageFailure>()('CoverageFailure', { message: Schema.String }) {}
const failure = (message: string) => new CoverageFailure({ message });

interface OwnerKey {
  readonly key: string;
  readonly owner: string;
}

const readReferenceOwners = Effect.gen(function* readReferenceOwners() {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(path.join(app, 'topology/reference-topology.json'));
  const { verticals } = yield* Schema.decodeEffect(topology)(source);
  return yield* Effect.forEach(
    verticals,
    ({ id, path: ownerPath }) =>
      Effect.gen(function* readOwner() {
        const manifest = yield* fs.readFileString(path.join(app, ownerPath, 'vertical.manifest.ts'));
        const [key, extra] = [...manifest.matchAll(/^\/\/ @ontos-module-id (?<key>\S+)$/gmu)].map(
          (match) => match.groups?.['key'],
        );
        if (key === undefined || extra !== undefined) {
          return yield* failure(`${id}: expected one generated @ontos-module-id marker`);
        }
        return { key, owner: id };
      }),
    { concurrency: 4 },
  );
});

export const coverageGaps = (
  expected: readonly OwnerKey[],
  published: readonly OwnerKey[],
  states: ReadonlyMap<string, string>,
): readonly string[] => {
  const byOwner = new Map(published.map(({ key, owner }) => [owner, key]));
  return expected.flatMap(({ key, owner }) => {
    const publishedKey = byOwner.get(owner);
    const state = states.get(key);
    return [
      ...(publishedKey === key
        ? []
        : [`${owner}: expected ${key} in composition, found ${publishedKey ?? 'no owner'}`]),
      ...(state === 'active' ? [] : [`${owner}: ${key} is ${state ?? 'missing'} in sales tenant`]),
    ];
  });
};

interface BaselineProbe {
  readonly column: string;
  readonly fixture: object;
  readonly legalEntityId?: string;
  readonly owner: string;
  readonly schema: string;
  readonly table: string;
}

// The original reset writes these owner snapshots at the sales demo company, sometimes at revision zero.
// Containment of a representative fixture ID proves more than snapshot existence or a positive revision.
const baselineProbes: readonly BaselineProbe[] = [
  {
    column: 'state',
    fixture: { tasks: [{ ref: { resourceId: demoId('work.tasks.task', 't01') } }] },
    owner: 'work-tasks',
    schema: 'work_tasks',
    table: 'work_states',
  },
  {
    column: 'state',
    fixture: { employees: [{ id: demoId('employee', 'obchod') }] },
    owner: 'workforce',
    schema: 'demo_workforce',
    table: 'workforce_states',
  },
  {
    column: 'state',
    fixture: { tags: [{ id: demoId('tag', 'vip') }] },
    owner: 'tagging',
    schema: 'demo_tagging',
    table: 'tagging_states',
  },
  {
    column: 'payload',
    fixture: { properties: [{ propertyRef: { resourceId: '76000000-0000-4000-8000-000000000001' } }] },
    owner: 'property-portfolio',
    schema: 'property_portfolio',
    table: 'state',
  },
  {
    column: 'snapshot',
    fixture: { occupancies: [{ occupancyRef: { resourceId: '76000000-0000-4000-8000-000000000020' } }] },
    owner: 'property-leasing',
    schema: 'property_leasing',
    table: 'state',
  },
  {
    column: 'snapshot',
    fixture: { contracts: [{ contractRef: { resourceId: '76000000-0000-4000-8000-000000000023' } }] },
    owner: 'legal-agreements',
    schema: 'legal_agreements',
    table: 'state',
  },
  {
    column: 'state',
    fixture: { opportunities: [{ title: opportunities[0]?.title ?? '' }] },
    owner: 'sales-pipeline',
    schema: 'demo_sales_pipeline',
    table: 'sales_pipeline_states',
  },
  {
    column: 'state',
    fixture: { clients: { items: [{ name: CLIENT_SEEDS[0]?.name ?? '' }] } },
    legalEntityId: crmDemoLegalEntityId,
    owner: 'crm',
    schema: 'demo_crm',
    table: 'crm_states',
  },
  {
    column: 'state',
    fixture: { events: [{ id: '73130000-0000-4000-8000-000000000101' }] },
    legalEntityId: rentalDemoLegalEntityId,
    owner: 'facility-operations',
    schema: 'facility_operations',
    table: 'agenda_states',
  },
];

const captureProbe = (owner: string, query: Effect.Effect<readonly { readonly present: boolean }[], SqlError>) =>
  query.pipe(
    Effect.map(([row]) => ({ owner, present: row?.present ?? false })),
    Effect.mapError(() => failure(`${owner}: unable to read canonical owner records`)),
  );

export const readOriginalBaseline = Effect.fn('Demo.readOriginalBaseline')(function* readOriginalBaseline(
  sql: PgClient.PgClient,
) {
  const readSnapshot = (probe: BaselineProbe) =>
    captureProbe(
      probe.owner,
      sql<{ readonly present: boolean }>`
          select exists (select 1 from ${sql(probe.schema)}.${sql(probe.table)}
            where tenant_id = ${demoTenantId} and legal_entity_id = ${probe.legalEntityId ?? demoLegalEntityId}
              and ${sql(probe.column)} @> ${sql.json(probe.fixture)}) as present
        `,
    );
  const snapshots = yield* Effect.all(baselineProbes.map(readSnapshot));
  const [customer] = salesDemoCustomers;
  if (customer === undefined) {
    return yield* failure('The original sales customer fixture is empty');
  }
  const counterpartyId = demoId('party.counterparty', `ico-${customer.ico}`);
  const scoped = sql`tenant_id = ${demoTenantId} and legal_entity_id = ${demoLegalEntityId}`;
  const finance = yield* captureProbe(
    'finance-billing',
    sql<{
      readonly present: boolean;
    }>`select exists(select 1 from finance_billing.invoices where ${scoped} and id = ${demoId('invoice', 'i01')}) as present`,
  );
  const merchandise = yield* captureProbe(
    'merchandise',
    sql<{ readonly present: boolean }>`
    select exists (select 1 from demo_merchandise.products where ${scoped} and id = ${demoId('product', 'p01')} and not archived)
      and exists (select 1 from demo_merchandise.orders where ${scoped} and id = ${demoId('order', 'r01')} and not removed)
      as present
  `,
  );
  const party = yield* captureProbe(
    'party-registry',
    sql<{ readonly present: boolean }>`
    select exists (select 1 from party.counterparty_role_periods where ${scoped}
      and counterparty_id = ${counterpartyId} and is_current and role_type = 'CUSTOMER' and state = 'ACTIVE') as present
  `,
  );
  const customerContext = yield* captureProbe(
    'commerce-customer-context',
    sql<{ readonly present: boolean }>`
    select exists (select 1 from commerce_customer_context.counterparty_purchasing_profiles as counterparty
      join commerce_customer_context.customer_profiles as profile
        on profile.customer_profile_id = counterparty.counterparty_purchasing_profile_id
        and profile.tenant_id = counterparty.tenant_id and profile.legal_entity_id = counterparty.legal_entity_id
      where counterparty.tenant_id = ${demoTenantId} and counterparty.legal_entity_id = ${demoLegalEntityId}
        and counterparty.counterparty_resource_id = ${counterpartyId}
        and profile.profile_kind = 'COUNTERPARTY' and profile.lifecycle = 'ACTIVE') as present
  `,
  );
  return [...snapshots, finance, merchandise, party, customerContext];
});

const main = Effect.gen(function* verifyLocalModuleCoverage() {
  const port = yield* Config.String('DEMO_COMPOSITION_PORT').pipe(Config.withDefault('3041'));
  const compositionUrl = yield* Config.schema(Schema.URLFromString, 'ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL').pipe(
    Config.withDefault(new URL(`http://127.0.0.1:${port}/active`)),
  );
  if (
    compositionUrl.protocol !== 'http:' ||
    !loopback.has(compositionUrl.hostname) ||
    compositionUrl.pathname !== '/active' ||
    compositionUrl.username ||
    compositionUrl.password ||
    compositionUrl.search ||
    compositionUrl.hash
  ) {
    return yield* failure('Composition URL must be an HTTP loopback /active endpoint');
  }
  const database = yield* loadAdministrativeDatabaseConnection();
  const demoDatabase = yield* Config.String('ONTOS_DEMO_DATABASE_NAME').pipe(Config.withDefault('siampark_demo'));
  if (
    !loopback.has(database.host) ||
    database.database !== demoDatabase ||
    !/^siampark_demo(?:_cold_\d+)?$/u.test(demoDatabase)
  ) {
    return yield* failure('DATABASE_ADMIN_URL must target the local ONTOS_DEMO_DATABASE_NAME');
  }
  const expected = yield* readReferenceOwners;
  const http = yield* HttpClient.HttpClient;
  const response = yield* http
    .get(compositionUrl.href)
    .pipe(Effect.mapError(() => failure(`Could not read the running composition at ${compositionUrl.href}`)));
  if (response.status !== 200) {
    return yield* failure(`Composition endpoint returned HTTP ${response.status}`);
  }
  const { snapshot } = yield* response.text.pipe(
    Effect.flatMap(decodeActiveApplicationCompositionSnapshot),
    Effect.flatMap(checkActiveApplicationCompositionSnapshot),
  );
  const { modules, revision } = snapshot.composition;
  const sql = yield* PgClient.makeClient({ url: Redacted.make(database.connectionString) });
  const evidence = yield* sql.withTransaction(
    Effect.gen(function* readDemoEvidence() {
      yield* sql`set transaction isolation level repeatable read read only`;
      const [authority] = yield* sql<{ readonly matches: boolean }>`
      select (revision = ${revision} and phase = 'active' and valid_until > current_timestamp
        and (extract(epoch from valid_until) * 1000)::double precision = ${DateTime.toEpochMillis(snapshot.validUntil)}) as matches
      from core.application_composition_authority where authority_key = 'active'
    `;
      if (authority?.matches !== true) {
        return yield* failure('The checked HTTP composition has no matching active authority lease in this database');
      }
      const states = yield* sql<{ readonly module_key: string; readonly state: string }>`
      select module_key, state from core.tenant_module_states where tenant_id = ${demoTenantId}
    `;
      const gaps = coverageGaps(
        expected,
        modules.map(({ deployment, moduleId }) => ({ key: moduleId, owner: deployment.appId })),
        new Map(states.map(({ module_key, state }) => [module_key, state])),
      );
      const reads = yield* readOriginalBaseline(sql);
      return {
        gaps: [
          ...gaps,
          ...reads.flatMap(({ owner, present }) => (present ? [] : [`${owner}: baseline fixture absent`])),
        ],
        reads,
      };
    }),
  );
  yield* requireLiveActiveApplicationCompositionLease(snapshot);
  if (evidence.gaps.length > 0) {
    return yield* failure(evidence.gaps.join('\n'));
  }
  return yield* Console.log(
    [
      `Checked composition ${revision}; ${expected.length} reference owners active in sales tenant ${demoTenantId}`,
      ...expected.map(({ key, owner }) => `  ${owner}: ${key}`),
      `Original baseline fixture reads (${evidence.reads.length}): ${evidence.reads.map(({ owner }) => owner).join(', ')}`,
    ].join('\n'),
  );
});

if (import.meta.main) {
  NodeRuntime.runMain(
    main.pipe(
      Effect.timeout('30 seconds'),
      Effect.scoped,
      Effect.provide([NodeServices.layer, FetchHttpClient.layer, Reactivity.layer]),
    ),
  );
}
