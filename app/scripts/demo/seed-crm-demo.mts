import { NodeServices } from '@effect/platform-node';
import { Config, ConfigProvider, Console, DateTime, Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { fileURLToPath } from 'node:url';

import {
  ActivityCommandSchema,
  ApplyCommandPayloadSchema as ActivityPayload,
  ApplyCommandResultSchema as ActivityResult,
} from '../../verticals/crm-activities/shared/actions/apply-command.ts';
import { RecordsResponseSchema as Activities } from '../../verticals/crm-activities/shared/apis/records.ts';
import { demoCustomerLinks } from '../../verticals/crm/shared/imports/demo-seed.ts';
import { initialOrdersSample } from '../../verticals/crm/shared/imports/samples.ts';
import { CLIENT_SEEDS } from '../../verticals/crm/scripts/seed/clients.mts';
import { PLAN, VISITS } from '../../verticals/crm/scripts/seed/visits.mts';
import type { SeedAuthor, VisitSeed } from '../../verticals/crm/scripts/seed/visits.mts';
import { definedOnly } from '../../verticals/crm/shared/commands/context.ts';
import {
  ApplyCommandPayloadSchema as PipelinePayload,
  ApplyCommandResultSchema as PipelineResult,
} from '../../verticals/sales-pipeline/shared/actions/apply-command.ts';
import { RecordsResponseSchema as Opportunities } from '../../verticals/sales-pipeline/shared/apis/records.ts';
import { demoActivitySeeds } from '../siampark/fixtures.mts';
import { resetChildEnvironment, resetEnvironment } from '../siampark/reset-configuration.mts';
import { seedCrmPlan } from './crm-seed.mts';
import type { CrmSeedOwnerClient, CrmSeedPlan } from './crm-seed.mts';
import {
  crmDemoLegalEntityId,
  demoId,
  demoLegalEntityId,
  demoTenantId,
  rentalDemoLegalEntityId,
} from './fixture-ids.mts';
import { validateLocalFixtureTarget } from './local-demo-fixtures.mts';
import { crmPersonaPrincipalIds, siamparkRentalPersonas } from './permissions.mts';
import { opportunities, productByKey, snapshotPriceMinor } from './sales-plan.mts';
import { connectSeedClient, DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';
import { najemparkCrmPlan } from './seed-siampark-crm.mts';

/*
 * The CRM demo data of the local stack, written only through the owners' own Actions as a signed-in person of each
 * company, so every client, contact, visit, Opportunity and Activity is in staff search the moment it is committed:
 * Velkoobchod Hanák's CRM (vedouci@hanak.demo), Nájempark's CRM (management@najempark.demo), the commercial
 * company's sales pipeline (obchod@demo.ontos) and the Nájempark baseline's Activities (operations@najempark.demo).
 * A record the company already holds is left as it is, so a rerun only adds what is missing.
 */

const hanakLeadEmail = 'vedouci@hanak.demo';
const headOfSalesEmail = 'obchod@demo.ontos';
const operationsEmail = 'operations@najempark.demo';
const [najemparkManagement] = siamparkRentalPersonas;
const correctedFields = { Poznámka: 'note', Výsledek: 'result' } as const;
const salespersonOf = (who: SeedAuthor) => (who === 'lead' ? undefined : who);

/** A seeded visit as first recorded, and the correction that gives it its seeded value with the seeded reason. */
const correctedVisit = (visit: VisitSeed) => {
  const [correction] = visit.corrections ?? [];
  const field = correction === undefined ? undefined : correctedFields[correction.field];
  const first = correction?.previous;
  const reason = definedOnly({ reason: correction?.reason });
  return {
    correction:
      correction?.next === undefined
        ? undefined
        : { ...reason, ...(field === 'note' ? { note: correction.next } : { result: correction.next }) },
    first: definedOnly({ note: field === 'note' ? first : undefined, result: field === 'result' ? first : undefined }),
  };
};

/** Velkoobchod Hanák's CRM at `now`: dates relative to the seed day, as the demo always shows recent work. */
export const hanakCrmPlan = (now: DateTime.Utc): CrmSeedPlan => {
  const today = DateTime.startOf(now, 'day');
  // Prague is UTC+1/UTC+2; one hour offset keeps every seeded time inside working hours either way.
  const localAt = (daysAgo: number, hour: number) =>
    DateTime.formatIso(
      DateTime.add(DateTime.subtract(today, { days: daysAgo }), { minutes: Math.round((hour - 1) * 60) }),
    );
  const day = (inDays: number) => DateTime.formatIso(DateTime.add(today, { days: inDays })).slice(0, 10);
  const { csv, fileName } = initialOrdersSample();
  return {
    clients: CLIENT_SEEDS.map(
      ({ archivedDaysAgo, key, kind, owner, previousOwner, reassignedDaysAgo: _at, reassignReason, ...create }) => ({
        archived: archivedDaysAgo !== undefined,
        assignReason: reassignReason,
        create: { ...create, kind: kind ?? 'organization' },
        key,
        owner,
        previousOwner,
      }),
    ),
    imports: [{ csv, fileName }],
    label: 'Velkoobchod Hanák CRM',
    links: demoCustomerLinks.map(({ clientKey, externalCustomerId, source }) => ({
      client: clientKey,
      link: { externalCustomerId, source },
    })),
    plan: PLAN.map((item) => ({
      client: item.client,
      done: item.done === undefined ? undefined : definedOnly({ doneNote: item.done.note }),
      plan: { ...definedOnly({ note: item.note }), dueDate: day(item.dueInDays) },
      salesperson: item.rep,
    })),
    salespeople: [
      {
        key: 'a',
        register: {
          email: 'obchodnik.a@hanak.demo',
          name: 'Jan Novák',
          phone: '+420 602 111 222',
          principalId: crmPersonaPrincipalIds.repA,
        },
      },
      {
        key: 'b',
        register: {
          email: 'obchodnik.b@hanak.demo',
          name: 'Petra Svobodová',
          phone: '+420 603 333 444',
          principalId: crmPersonaPrincipalIds.repB,
        },
      },
    ],
    visits: VISITS.map((visit) => {
      const { client, corrections: _corrections, daysAgo, hour, key: _key, nextStepInDays, rep, ...record } = visit;
      const { correction, first } = correctedVisit(visit);
      return {
        client,
        correction,
        record: {
          ...record,
          ...first,
          ...definedOnly({ nextStepDate: nextStepInDays === undefined ? undefined : day(nextStepInDays) }),
          occurredAt: localAt(daysAgo, hour),
        },
        salesperson: salespersonOf(rep),
      };
    }),
  };
};

const PipelineCommand = Schema.toEncoded(PipelinePayload);

/** The commercial company's planned Opportunities, each created once (by title and customer) in its planned stage. */
export const seedPipeline = Effect.fn('CrmDemo.pipeline')(function* seedPipeline(
  client: CrmSeedOwnerClient,
  now: DateTime.Utc,
) {
  const audience = 'sales-pipeline';
  const current = yield* client.read(audience, Schema.toEncoded(Opportunities));
  const held = new Set(current.items.map(({ partyId, title }) => `${partyId}\u0000${title}`));
  let { revision } = current;
  let created = 0;
  for (const planned of opportunities) {
    const partyId = demoId('customer', planned.customerKey);
    if (held.has(`${partyId}\u0000${planned.title}`)) {
      continue;
    }
    const lines = yield* Effect.all(
      planned.lines.map((line) =>
        productByKey(line.productKey).pipe(
          Effect.map((product) => ({
            productId: demoId('product', line.productKey),
            productName: product.name,
            quantity: line.quantity,
            unitPriceMinor: snapshotPriceMinor(product, planned.closedDaysAgo ?? 0),
            vatRate: product.vatRate,
          })),
        ),
      ),
    );
    const expectedCloseDate = DateTime.formatIsoDateUtc(
      planned.closedDaysAgo === null
        ? DateTime.add(now, { days: planned.expectedCloseInDays })
        : DateTime.subtract(now, { days: planned.closedDaysAgo }),
    );
    const command = {
      _tag: 'CreateOpportunity',
      expectedCloseDate,
      lines,
      partyId,
      stage: planned.stage,
      title: planned.title,
    };
    const payload = yield* Schema.decodeUnknownEffect(PipelineCommand)({
      command:
        planned.ownerKey === null ? command : { ...command, ownerEmployeeId: demoId('employee', planned.ownerKey) },
      expectedRevision: revision,
    });
    ({ revision } = yield* client.call(
      audience,
      `/${audience}/actions/apply-command`,
      PipelineCommand,
      payload,
      Schema.toEncoded(PipelineResult),
      true,
    ));
    created += 1;
  }
  return yield* Console.log(`Sales pipeline: ${created} of ${opportunities.length} Opportunities created.`);
});

/** The Nájempark baseline's Activities, each recorded once (by summary) with its Party and follow-up Task checked. */
const seedActivities = Effect.fn('CrmDemo.activities')(function* seedActivities(client: SeedClient) {
  const audience = 'crm-activities';
  let records = yield* client.read(audience, Activities);
  let created = 0;
  for (const seed of demoActivitySeeds) {
    if (records.items.some(({ summary }) => summary === seed.summary)) {
      continue;
    }
    const command = yield* Schema.decodeUnknownEffect(ActivityCommandSchema)({ ...seed, _tag: 'RecordActivity' });
    yield* client.call(
      audience,
      `/${audience}/actions/apply-command`,
      ActivityPayload,
      { command, expectedRevision: records.revision },
      ActivityResult,
      true,
      'followUpTaskRef' in seed ? ['party-registry', 'work-tasks'] : ['party-registry'],
    );
    created += 1;
    records = yield* client.read(audience, Activities);
  }
  return yield* Console.log(`Nájempark Activities: ${created} of ${demoActivitySeeds.length} recorded.`);
});

/** Every CRM demo company of the local stack at `shellUrl`, each through a session of one of its own people. */
export const seedCrmDemo = Effect.fn('CrmDemo.seed')(function* seedCrmDemo(
  shellUrl: string,
  password: Redacted.Redacted,
) {
  const now = yield* DateTime.now;
  const as = <A, E, R>(email: string, legalEntityId: string, run: (client: SeedClient) => Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.acquireRelease(
        connectSeedClient({ legalEntityId, shellUrl, tenantId: demoTenantId }, email, password),
        (client) => Effect.ignore(client.signOut),
      ).pipe(Effect.flatMap(run)),
    );
  yield* as(hanakLeadEmail, crmDemoLegalEntityId, (client) => seedCrmPlan(client, hanakCrmPlan(now)));
  const najempark = yield* najemparkCrmPlan(now);
  yield* as(najemparkManagement.email, rentalDemoLegalEntityId, (client) => seedCrmPlan(client, najempark));
  yield* as(headOfSalesEmail, demoLegalEntityId, (client) => seedPipeline(client, now));
  yield* as(operationsEmail, demoLegalEntityId, seedActivities);
});

const main = (apply: boolean) =>
  Effect.gen(function* runCrmDemoSeed() {
    if (!apply) {
      return yield* Console.log('No data changed. Run with --apply against the running local demo stack.');
    }
    const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
    const provider = ConfigProvider.orElse(
      ConfigProvider.fromEnv(),
      yield* ConfigProvider.fromDotEnv({ path: envFile }),
    );
    const environment = resetChildEnvironment(yield* resetEnvironment.parse(provider));
    const { shellOrigin } = yield* validateLocalFixtureTarget(environment);
    const password = yield* Config.Redacted('ONTOS_DEMO_PASSWORD').pipe(
      Config.withDefault(Redacted.make('password1234')),
    );
    return yield* seedCrmDemo(shellOrigin, password);
  });

if (import.meta.main) {
  const command = Command.make(
    'seed-crm-demo',
    { apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)) },
    ({ apply }) => main(apply),
  ).pipe(Command.withDescription('Seed the local CRM, sales pipeline and Activities demo through the owner Actions.'));
  const exit = await Effect.runPromiseExit(
    Command.run(command, { version: '1.0.0' }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
      Effect.tapError((failure) =>
        Console.error(Schema.is(DemoSeedError)(failure) ? failure.reason : `CRM demo seed failed (${failure._tag}).`),
      ),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
