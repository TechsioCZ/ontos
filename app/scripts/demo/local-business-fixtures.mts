import { NodeServices } from '@effect/platform-node';
import {
  CreateNoticeVersionPayloadSchema,
  CreateNoticeVersionResultSchema,
  NoticeVersionsRequestSchema,
  NoticeVersionsResponseSchema,
} from '@app/privacy/api';
import {
  Config,
  ConfigProvider,
  Console,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Redacted,
  Result,
  Schema,
} from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { fileURLToPath } from 'node:url';

import {
  ActivityCommandSchema,
  ApplyCommandPayloadSchema as ActivityPayload,
  ApplyCommandResultSchema as ActivityResult,
} from '../../verticals/crm-activities/shared/actions/apply-command.ts';
import { RecordsResponseSchema as Activities } from '../../verticals/crm-activities/shared/apis/records.ts';
import {
  RecordsRequestSchema as FacilityRequest,
  RecordsResponseSchema as FacilityRecords,
} from '../../verticals/facility-operations/shared/apis/records.ts';
import { ApplyCommandPayloadSchema as MetricPayload } from '../../verticals/sales-insights/shared/actions/apply-command.ts';
import { RecordsResponseSchema as Metrics } from '../../verticals/sales-insights/shared/apis/records.ts';
import { resetChildEnvironment, resetEnvironment } from '../siampark/reset-configuration.mts';
import { demoId, demoTenantId, rentalDemoLegalEntityId } from './fixture-ids.mts';
import { validateLocalFixtureTarget } from './local-demo-fixtures.mts';
import { siamparkRentalPersonas } from './permissions.mts';
import { seedRentalProperties } from './rental-seed.mts';
import { existingSeedCustomer, seedCustomerList } from './rental-seed-customer.mts';
import { seedCheckpointDirectory, seedWriteCheckpoint } from './seed-checkpoint.mts';
import { connectSeedClient, DemoSeedError, ownerAction } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';
import { localRootProjectSpecs, seedProjects } from './seed-projects.mts';
import { seedSiamparkCaseRecords } from './seed-siampark-cases.mts';
import { seedFacilityOperations } from './seed-siampark-ops.mts';

const fail = (reason: string) => new DemoSeedError({ reason });
const localOperatorEmail = 'operator@local-demo.example';
const managementEmail = siamparkRentalPersonas[0].email;
const customerName = 'Kavárna Na Nábřeží s.r.o.';
const fixtureTime = '2026-10-05T09:00:00.000Z';
const activitySpecs = [
  { kind: 'MEETING', summary: 'R101: prohlídka s kavárnou, ověřit odvětrání a přístup do skladu.' },
  { kind: 'EMAIL', summary: 'R101: kavárně zaslán půdorys prostoru a návrh termínu dalšího jednání.' },
] as const;

/** Never overwrite a record when its fixture key resolves to conflicting owner data. */
export const findBusinessFixture = <A,>(label: string, matches: readonly A[], isExpected: (row: A) => boolean) => {
  const [row] = matches;
  if (matches.length > 1 || (row !== undefined && !isExpected(row))) {
    return Effect.fail(fail(`Local fixture conflicts with existing data: ${label}.`));
  }
  return Effect.succeed(row);
};

const seedActivities = Effect.fn('LocalBusinessFixtures.activities')(function* seedActivities(client: SeedClient) {
  const customer = yield* existingSeedCustomer(yield* seedCustomerList(client), customerName);
  if (customer === undefined) {
    return yield* fail('Nájempark case customer is missing from the Party Registry.');
  }
  const audience = 'crm-activities';
  let records = yield* client.read(audience, Activities);
  for (const spec of activitySpecs) {
    const lookup = (snapshot: typeof Activities.Type) =>
      findBusinessFixture(
        spec.summary,
        snapshot.items.filter((item) => item.summary === spec.summary),
        (item) => item.kind === spec.kind && item.partyRef?.resourceId === customer.partyRef.resourceId,
      );
    if ((yield* lookup(records)) !== undefined) {
      continue;
    }
    const command = yield* Schema.decodeUnknownEffect(ActivityCommandSchema)({
      ...spec,
      _tag: 'RecordActivity',
      counterpartyRef: customer.counterpartyRef,
      occurredAt: fixtureTime,
      ownerPrincipalRef: records.actorPrincipalRef,
    });
    yield* client.call(
      audience,
      '/crm-activities/actions/apply-command',
      ActivityPayload,
      { command, expectedRevision: records.revision },
      ActivityResult,
      true,
      ['party-registry'],
    );
    records = yield* client.read(audience, Activities);
    if ((yield* lookup(records)) === undefined) {
      return yield* fail(`CRM activity not visible in owner readback: ${spec.summary}.`);
    }
  }
  return yield* Console.log(`CRM Activities: ${activitySpecs.length} R101 interactions verified.`);
});

const noticeId = demoId('privacy.notice', 'local-najempark-viewings');
const noticeInput = {
  applicableScope: {
    facts: [{ dimension: 'CONTROLLER_SCOPE', value: rentalDemoLegalEntityId }],
    operation: 'RENTAL_VIEWING_NOTICE',
    processingScopeRef: { scopeId: 'demo.najempark.viewing', scopeType: 'privacy.processing-scope' },
  },
  contentIdentity: 'demo.najempark.viewing.cs.v1',
  effectiveFrom: fixtureTime,
  evidenceArtifactRef: null,
  language: 'cs',
  wording:
    'Ukázkové oznámení Nájempark: kontaktní údaje slouží pouze k domluvení prohlídky prostoru a k odpovědi na dotaz.',
} satisfies typeof CreateNoticeVersionPayloadSchema.Type.input;

const seedNotice = Effect.fn('LocalBusinessFixtures.notice')(function* seedNotice(client: SeedClient) {
  const read = client.call(
    'privacy',
    '/reads/notice-versions',
    NoticeVersionsRequestSchema,
    { asOf: DateTime.formatIso(yield* DateTime.now), languages: ['cs'], noticeRefs: [noticeId] },
    NoticeVersionsResponseSchema,
  );
  const verify = (items: typeof NoticeVersionsResponseSchema.Type.items) =>
    findBusinessFixture(
      noticeInput.contentIdentity,
      items,
      (item) =>
        item.noticeRef.resourceId === noticeId &&
        item.contentIdentity === noticeInput.contentIdentity &&
        item.wording === noticeInput.wording,
    );
  if ((yield* verify((yield* read).items)) === undefined) {
    yield* client.call(
      'privacy',
      '/privacy/actions/create-notice-version',
      CreateNoticeVersionPayloadSchema,
      { input: noticeInput, noticeId },
      CreateNoticeVersionResultSchema,
      true,
    );
    if ((yield* verify((yield* read).items)) === undefined) {
      return yield* fail('Nájempark Privacy notice not visible in owner readback.');
    }
  }
  return yield* Console.log(
    'Privacy: verified Czech viewing notice template (no consent or delivery evidence recorded).',
  );
});

const metricTitle = 'R101: připravit podklady k nabídce pronájmu';
const findMetric = (snapshot: typeof Metrics.Type) =>
  findBusinessFixture(
    metricTitle,
    snapshot.items.filter(({ title }) => title === metricTitle),
    () => true,
  );
const seedMetric = Effect.fn('LocalBusinessFixtures.metric')(function* seedMetric(client: SeedClient) {
  const audience = 'sales-insights';
  const read = client.read(audience, Metrics);
  let records = yield* read;
  if ((yield* findMetric(records)) === undefined) {
    yield* client.apply(
      audience,
      ownerAction('apply-command', MetricPayload),
      {
        _tag: 'CreateMetric',
        description: 'Ověřit půdorys, sklad a odvětrání před zasláním nabídky kavárně.',
        title: metricTitle,
      },
      records.revision,
    );
    records = yield* read;
    if ((yield* findMetric(records)) === undefined) {
      return yield* fail('R101 metric not visible in Sales Insights readback.');
    }
  }
  return yield* Console.log(`Sales Insights: R101 metric verified; ${records.indicators.open} open in Nájempark.`);
});

const verifyFacility = Effect.fn('LocalBusinessFixtures.facility')(function* verifyFacility(client: SeedClient) {
  const { agendas } = yield* client.call('facility-operations', '/reads/records', FacilityRequest, {}, FacilityRecords);
  const counts = {
    agenda: agendas.agenda?.state.events.length ?? 0,
    assets: agendas.assets?.state.assets.length ?? 0,
    documents: agendas.documents?.state.documents.length ?? 0,
    meters: agendas.meters?.state.meters.length ?? 0,
    purchasing: agendas.purchasing?.state.items.length ?? 0,
    security: agendas.security?.state.devices.length ?? 0,
  };
  const entries = Object.entries(counts);
  const missing = entries.filter(([, count]) => count === 0).map(([agenda]) => agenda);
  if (missing.length > 0) {
    return yield* fail(`Facility owner readback has no records for: ${missing.join(', ')}.`);
  }
  const summary = entries.map(([agenda, count]) => `${agenda} ${count}`).join(', ');
  return yield* Console.log(`Facility Operations: ${summary}.`);
});

const describeFailure = (failure: { readonly _tag: string }) =>
  Schema.is(DemoSeedError)(failure)
    ? failure.reason
        .split(/(?<status>: HTTP \d+)/u)
        .slice(0, 2)
        .join('')
    : `Local business fixtures stopped (${failure._tag}).`;

const ownerStep = <E extends { readonly _tag: string }, R>(name: string, run: Effect.Effect<void, E, R>) =>
  Effect.gen(function* runOwnerStep() {
    const checked = yield* Effect.result(run);
    if (Result.isFailure(checked)) {
      yield* Console.error(`${name}: ${describeFailure(checked.failure)}`);
      return [name];
    }
    return [];
  });

const main = (apply: boolean) =>
  Effect.gen(function* runBusinessFixtures() {
    if (!apply) {
      return yield* Console.log('No data changed. Run with --apply against the bootstrapped local Siampark demo.');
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
    const target = { legalEntityId: rentalDemoLegalEntityId, shellUrl: shellOrigin, tenantId: demoTenantId };
    const fs = yield* FileSystem.FileSystem;
    const directory = seedCheckpointDirectory(
      target,
      `.scratch/local-business-fixtures/${environment.ONTOS_DEMO_DATABASE_NAME}`,
    );
    const session = (email: string, checkpoint?: string) =>
      Effect.acquireRelease(
        connectSeedClient(
          target,
          email,
          password,
          checkpoint === undefined ? undefined : seedWriteCheckpoint(fs, checkpoint),
        ),
        (client) => Effect.ignore(client.signOut),
      );
    const operator = session(localOperatorEmail, `${directory}/operator`);
    const management = session(managementEmail, directory);
    const steps = [
      ownerStep(
        'Projects (roots only)',
        Effect.scoped(seedProjects(shellOrigin, localOperatorEmail, password, true, localRootProjectSpecs)),
      ),
      ownerStep(
        'Facility Operations',
        seedFacilityOperations(environment, { missingOnly: true, salesDemo: true, validateOnly: false }).pipe(
          Effect.andThen(Effect.scoped(management.pipe(Effect.flatMap(verifyFacility)))),
        ),
      ),
      ownerStep(
        'Nájempark Properties and units',
        Effect.scoped(session(managementEmail).pipe(Effect.flatMap(seedRentalProperties), Effect.asVoid)),
      ),
      ownerStep('Privacy', Effect.scoped(operator.pipe(Effect.flatMap(seedNotice)))),
      ownerStep(
        'Rental cases',
        Effect.scoped(
          management.pipe(
            Effect.flatMap((client) =>
              seedSiamparkCaseRecords(
                client,
                target,
                {
                  external: demoId('workforce.employee', 'siampark-external'),
                  management: demoId('workforce.employee', 'siampark-management'),
                },
                directory,
              ),
            ),
            Effect.flatMap(({ items }) =>
              Console.log(`Nájempark: reviewed rental opportunities verified (${items.length} total).`),
            ),
          ),
        ),
      ),
      // The baseline replaces the Activities aggregate but retains Core's Action receipts.
      // Reconcile by the owner record and its revision, not a key from before the reset.
      ownerStep('CRM Activities', Effect.scoped(session(managementEmail).pipe(Effect.flatMap(seedActivities)))),
      ownerStep('Sales Insights', Effect.scoped(operator.pipe(Effect.flatMap(seedMetric)))),
    ];
    const blocked = (yield* Effect.all(steps)).flat();
    if (blocked.length > 0) {
      return yield* fail(`Business fixtures blocked: ${blocked.join(', ')}.`);
    }
    return yield* Effect.void;
  });

if (import.meta.main) {
  const command = Command.make(
    'local-business-fixtures',
    { apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)) },
    ({ apply }) => main(apply),
  ).pipe(
    Command.withDescription(
      'Seed the local business demo. Projects are root-only: nested creates remain blocked by the Projects destination-authority HTTP 503.',
    ),
  );
  const exit = await Effect.runPromiseExit(
    Command.run(command, { version: '1.0.0' }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
      Effect.tapError((failure) => Console.error(describeFailure(failure))),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
