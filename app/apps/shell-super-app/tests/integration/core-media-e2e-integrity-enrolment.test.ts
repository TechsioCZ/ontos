import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Deferred, Effect, Exit, Fiber, FileSystem, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { observeOutcome, observeOutcomes } from '../../../../scripts/integration/support/core-media-observations.mts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { ProvenMediaIntegrityFinding } from '../../../../packages/core-runtime/src/media/integrity-contract.ts';
import { mediaRecoveryRef } from '../../../../packages/core-runtime/src/media/recovery-log.ts';
import { verifyReadyMediaAsset } from '../../../../packages/core-runtime/src/media/verified-read.ts';
import { changeSystemWorkloadEnrollmentAction } from '../../../../packages/core-runtime/src/modules/actions/change-system-workload-enrollment.action.ts';
import { recordAssetIntegrityFailureAction } from '../../../../packages/core-runtime/src/modules/actions/record-asset-integrity-failure.action.ts';
import {
  InstalledModuleCatalogService,
  buildInstalledModuleCatalog,
} from '../../../../packages/core-runtime/src/modules/catalog.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, principalOf, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import {
  currentOf,
  downloadOf,
  failureTagOf,
  needed,
  patternBytes,
  putBytes,
  refOf,
  requireFaultInjection,
  reserve,
  rowOf,
} from '../support/core-media-e2e-steps.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED on the real composition (production Shell, Core runtime, PostgreSQL, SpiceDB) over an
 * S3-compatible EMULATOR (MinIO), NOT R2. The corruption is CONTROLLED FAULT INJECTION: the stored bytes of a ready
 * asset are replaced out of band at the emulator.
 *
 * What an operator of `core.media.integrity` can rely on (CORE_MEDIA.md, "Enrolling the integrity principal"):
 * the enrolment is ONE active `system` principal of the tenant holding ONE active binding, for exactly this key, and the
 * Shell then closes proven corruption as `failed`. An ineligible binding (no principal, a principal that is not of kind `system`,
 * a disabled principal, a revoked binding) records nothing, leaves the asset `ready` and is written to the log as
 * `core.media.integrity.unrecorded` with the refusal; enrolling the exact principal afterwards records the very same
 * corruption on the next download. A stage accounts file `workloads` entry binds an account (a person), which is such a
 * non-`system` principal; the suite stands a service principal in for it.
 *
 * Most scenarios here enrol with a fixture's SQL (`enrolSystemWorkload`), the way every other end-to-end proof enrols
 * its workload: they prove what the Shell does with an enrolment. One scenario proves how an operator creates one:
 * the tenant's owner (a tenant administrator holding every capability) runs the real Core Action
 * `core.identity.change-system-workload-enrollment` for module `core.media` and workload `core.media.integrity`
 * through the world's Action runtime and the real access gate, with NO `tenant_module_states` row and NO installed
 * contract for `core.media` (Core declares its own system modules in `core-system-workloads.ts`), and the Shell then
 * records proven corruption as `failed`.
 *
 * A write of the verdict that the database refuses (CONTROLLED FAULT INJECTION: a trigger refuses `failed`) is the same
 * for the reader and the operator: the transfer is aborted, the asset stays `ready`, one unrecorded line names the kind of
 * failure and nothing of the object, and the next download records the same corruption once the database accepts it.
 *
 * The enrolment is also bounded to its tenant: the last scenario hands the enrolled principal of one tenant a genuine
 * finding and the asset of ANOTHER tenant, through the real Action runtime and the real access gate, and the answer is
 * the one a missing asset gets.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

const WORKLOAD_KEY = 'core.media.integrity';
const UNRECORDED = 'core.media.integrity.unrecorded';
const DENIED = 'SystemPrincipalContextDeniedError';
const uploaderCapabilities = [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm];
const readerCapabilities = [MEDIA_CAPABILITIES.metadata, MEDIA_CAPABILITIES.download];

const person = (world: MediaE2eWorld, name: string): E2eActor => {
  const actor = world.people.get(name);
  if (actor === undefined) {
    throw new Error(`The world has no ${name}`);
  }
  return actor;
};

/** A ready asset whose stored bytes were then replaced by other bytes of the same length: proven corruption on download. */
const corruptReadyAsset = Effect.fn('CoreMediaE2e.corruptReadyAsset')(function* corruptReadyAsset(
  world: MediaE2eWorld,
  edge: Effect.Success<MediaE2eWorld['shell']>,
) {
  const uploader = person(world, 'uploader');
  const bytes = patternBytes(70_001);
  const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: 'enrolment-1' })).mediaAssetRef.resourceId;
  expect((yield* putBytes(edge, uploader, id, bytes)).status).toBe(200);
  yield* world.replaceStoredObject(
    id,
    patternBytes(70_001).map((byte, index) => (index === 70_000 ? (byte + 1) % 256 : byte)),
  );
  return id;
});

/** Downloads the asset to its end: the transfer of a corrupt object never ends cleanly. */
const downloadCorrupt = Effect.fn('CoreMediaE2e.downloadCorrupt')(function* downloadCorrupt(
  edge: Effect.Success<MediaE2eWorld['shell']>,
  reader: E2eActor,
  id: string,
) {
  const response = yield* edge.open({ actor: reader, method: 'GET', path: `/core/media/assets/${id}/content` });
  expect(response.status).toBe(200);
  return yield* Effect.exit(Effect.tryPromise(() => response.arrayBuffer()));
});

/** What an operator verifies: the principals bound to the key in the tenant, with their kind and status. */
const bindingsOf = (world: MediaE2eWorld) =>
  world.admin
    .unsafe<{
      readonly binding_incarnation: string;
      readonly binding_status: string;
      readonly bound_keys: string;
      readonly kind: string;
      readonly principal_id: string;
      readonly principal_status: string;
    }>(
      `select p.principal_id, b.incarnation as binding_incarnation, p.kind, p.status as principal_status, b.status as binding_status,
              (select string_agg(other.workload_key, ',' order by other.workload_key)
                 from core.access_workload_bindings other
                where other.tenant_id = p.tenant_id and other.principal_id = p.principal_id) as bound_keys
         from core.access_workload_bindings b
         join core.principals p on p.tenant_id = b.tenant_id and p.principal_id = b.principal_id
        where b.tenant_id = $1 and b.workload_key = $2
        order by p.principal_id`,
      [world.tenantId, WORKLOAD_KEY],
    )
    .pipe(Effect.orDie);
/** Run the operator's actual read-only check, including the distinction between eligible and dedicated. */
const holdersOf = Effect.fn('CoreMediaE2e.holders')(
  function* holdersOf(world: MediaE2eWorld) {
    const fs = yield* FileSystem.FileSystem;
    const guide = yield* fs.readFileString(
      new URL('../../../../docs/architecture/CORE_MEDIA.md', import.meta.url).pathname,
    );
    const query = yield* needed(
      /```sql\n(?<query>with eligible as [\s\S]*?)```/u.exec(guide)?.groups?.['query'],
      'integrity enrolment query',
    );
    const [counts] = yield* world.admin.unsafe<{
      readonly dedicated: number;
      readonly eligible: number;
      readonly principal_id: string | null;
    }>(query, [world.tenantId]);
    return yield* needed(counts, 'enrolment counts');
  },
  Effect.provide(NodeServices.layer),
  Effect.orDie,
);

const rowStateOf = (world: MediaE2eWorld, mediaAssetId: string) =>
  rowOf(world, mediaAssetId).pipe(Effect.map((row) => row?.processing_status ?? 'MISSING'));

const observeHolders = (
  ctx: Parameters<typeof observeOutcome>[0],
  label: string,
  expected: 0 | 1,
  holders: Effect.Success<ReturnType<typeof holdersOf>>,
) => {
  observeOutcome(ctx, `${label}, eligible holders`, expected, holders.eligible);
  observeOutcome(ctx, `${label}, dedicated holders`, expected, holders.dedicated);
};

/** A second invocation or a second committed finding would produce a second row. */
const recordingOf = Effect.fn('CoreMediaE2e.recording')(function* recordingOf(
  world: MediaE2eWorld,
  principalId: string,
) {
  const rows = yield* world.admin.unsafe<{
    readonly action_invocation_id: string;
    readonly audit_actor: string | null;
    readonly finding: string | null;
    readonly principal_id: string;
    readonly status: string;
  }>(
    `select i.action_invocation_id, i.principal_id, i.status, a.principal_id as audit_actor,
            a.evidence_json->>'finding' as finding
       from core.action_invocations i
       left join core.audit_events a on a.tenant_id = i.tenant_id and a.action_invocation_id = i.action_invocation_id
         and a.evidence_json ? 'finding'
      where i.tenant_id = $1 and i.action_key = 'core.media.record-asset-integrity-failure'`,
    [world.tenantId],
  );
  expect(rows).toHaveLength(1);
  const row = yield* needed(rows[0], 'integrity invocation');
  expect(row.principal_id).toBe(principalId);
  return row;
}, Effect.orDie);

const committedFinding = (principalId: string) => ({
  audit_actor: principalId,
  finding: 'integrity_failed',
  status: 'succeeded',
});

/** Hold the final HEAD after each GET was admitted. Let one commit before the other reports the same proof. */
const holdDownload = Effect.fn('CoreMediaE2e.holdDownload')(function* holdDownload(
  faults: Effect.Success<ReturnType<typeof requireFaultInjection>>['faults'],
  edge: Effect.Success<MediaE2eWorld['shell']>,
  reader: E2eActor,
  id: string,
  key: string,
) {
  const held = yield* Deferred.make<() => void>();
  faults.setRules([
    {
      fault: {
        held: (forward) => {
          Deferred.doneUnsafe(held, Effect.succeed(forward));
        },
        kind: 'hold',
      },
      method: 'HEAD',
      pathIncludes: key,
    },
  ]);
  const transfer = yield* downloadCorrupt(edge, reader, id).pipe(Effect.forkChild);
  const forward = yield* Effect.raceFirst(
    Deferred.await(held),
    Fiber.join(transfer).pipe(Effect.andThen(Effect.die('Download ended before the closing HEAD was held'))),
  );
  const release = yield* Effect.cached(Effect.sync(forward));
  yield* Effect.addFinalizer(() => release);
  return { finish: release.pipe(Effect.andThen(Fiber.join(transfer))) };
});

const refusedDownload = Effect.fn('CoreMediaE2e.refusedDownload')(function* refusedDownload(
  world: MediaE2eWorld,
  edge: Effect.Success<MediaE2eWorld['shell']>,
  reader: E2eActor,
  id: string,
) {
  // A sequence advance survives the rollback. Only the matching UPDATE can cause it.
  yield* world.admin.unsafe('create sequence core.d20_e2e_attempt');
  yield* Effect.addFinalizer(() => world.admin.unsafe('drop sequence core.d20_e2e_attempt').pipe(Effect.orDie));
  yield* world.admin.unsafe(
    `create function core.d20_e2e_refuse_failed() returns trigger language plpgsql
     security definer set search_path = pg_catalog as $$ begin
       perform nextval('core.d20_e2e_attempt');
       raise exception 'D20_REFUSED_UPDATE';
     end $$`,
  );
  yield* Effect.addFinalizer(() =>
    world.admin.unsafe('drop function core.d20_e2e_refuse_failed() cascade').pipe(Effect.orDie),
  );
  yield* world.admin.unsafe(
    `create trigger d20_e2e_refuse_failed before update on core.media_assets for each row
     when (old.tenant_id = '${world.tenantId}' and old.media_asset_id = '${id}'
       and old.processing_status = 'ready' and new.processing_status = 'failed')
     execute function core.d20_e2e_refuse_failed()`,
  );
  const failed = yield* downloadCorrupt(edge, reader, id);
  const attempts = yield* world.admin.unsafe('select is_called, last_value::int from core.d20_e2e_attempt');
  expect(attempts).toEqual([{ is_called: true, last_value: 1 }]);
  return failed;
}, Effect.scoped);

const emptyInstalledCatalog = {
  loadForRevision: () => Effect.succeed(buildInstalledModuleCatalog([])),
};

/** ENROLL or END of one `core.media` workload, run as the actor through the world's Action runtime and the real gate. */
const enrolAs = (
  world: MediaE2eWorld,
  actor: E2eActor,
  change: { readonly _tag: 'END' | 'ENROLL'; readonly workloadKey: string },
  idempotencyKey: string,
) =>
  Effect.gen(function* runEnrollment() {
    return yield* world.actions
      .runAction({
        payload: { ...change, moduleKey: 'core.media', reason: 'The tenant records proven Core Media corruption' },
        principal: yield* principalOf(actor),
        registration: changeSystemWorkloadEnrollmentAction,
        savedReply: 'answer',
        transport: { correlationId: `e2e-enrol-${idempotencyKey}`, idempotencyKey },
      })
      .pipe(
        Effect.provideService(InstalledModuleCatalogService, emptyInstalledCatalog),
        Effect.provide(NodeCrypto.layer),
      );
  });

/** The row facts a verified read needs, read by the harness's privileged connection (an observation, never a request). */
const verifiableRowOf = (world: MediaE2eWorld, mediaAssetId: string) =>
  world.admin
    .unsafe<{
      readonly byte_size: string;
      readonly content_disposal_requested_at: Date | null;
      readonly content_sha256: string;
      readonly processing_status: 'ready' | 'failed';
      readonly sealed_at: Date;
      readonly storage_key: string;
      readonly storage_object_version_ref: string | null;
      readonly storage_provider: string;
    }>(
      `select byte_size::text as byte_size, content_disposal_requested_at, content_sha256, processing_status,
              sealed_at, storage_key, storage_object_version_ref, storage_provider
         from core.media_assets where tenant_id = $1 and media_asset_id = $2`,
      [world.tenantId, mediaAssetId],
    )
    .pipe(
      Effect.flatMap((rows) => needed(rows[0], `asset ${mediaAssetId}`)),
      Effect.map((row) => ({
        byteSize: BigInt(row.byte_size),
        contentDisposalRequestedAt: row.content_disposal_requested_at,
        contentSha256: row.content_sha256,
        processingStatus: row.processing_status,
        sealedAt: row.sealed_at,
        storageKey: row.storage_key,
        storageObjectVersionRef: row.storage_object_version_ref,
        storageProvider: row.storage_provider,
      })),
      Effect.orDie,
    );

/** The finding the verified read produces for a corrupt asset of this world's tenant (on the real adapter). */
const findingOf = Effect.fn('CoreMediaE2e.findingOf')(function* findingOf(world: MediaE2eWorld, mediaAssetId: string) {
  const outcome = yield* world.withStorage(verifyReadyMediaAsset(yield* verifiableRowOf(world, mediaAssetId)));
  if (outcome.outcome !== 'integrity_failed') {
    return yield* Effect.die(`expected a finding, got ${outcome.outcome}`);
  }
  return outcome.finding;
});

/** The status of an asset of ANY tenant, and how often the integrity Action ran there. */
const foreignObservation = (world: MediaE2eWorld, tenantId: string, mediaAssetId: string) =>
  Effect.all({
    invocations: world.admin
      .unsafe<{ readonly count: string }>(
        `select count(*)::text as count from core.action_invocations
           where tenant_id = $1 and action_key = 'core.media.record-asset-integrity-failure'`,
        [tenantId],
      )
      .pipe(Effect.map((rows) => Number(rows[0]?.count ?? '0'))),
    status: world.admin
      .unsafe<{ readonly processing_status: string }>(
        'select processing_status from core.media_assets where tenant_id = $1 and media_asset_id = $2',
        [tenantId, mediaAssetId],
      )
      .pipe(Effect.map((rows) => rows[0]?.processing_status)),
  }).pipe(Effect.orDie);

const unrecordedOf = (entries: readonly string[]) => entries.filter((entry) => entry.includes(UNRECORDED));

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end: the enrolment of the integrity workload principal (#1428)',
  (suite) => {
    suite.effect(
      'the operator check excludes another job and a suspended tenant, and counts only other active bindings',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.gen(function* checkEnrolment() {
            yield* world.enrolSystemWorkload(WORKLOAD_KEY, world.tenantId, {
              systemWorkloadKey: 'core.media.fixture-other-job',
            });
            observeHolders(ctx, 'wrong job', 0, yield* holdersOf(world));
            const { principalId } = yield* world.enrolSystemWorkload(WORKLOAD_KEY, world.tenantId);
            yield* world.admin.unsafe(
              `insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
           values (gen_random_uuid(), $1, $2, 'core.media.module-ingest', gen_random_uuid(), 'active')`,
              [world.tenantId, principalId],
            );
            expect(yield* holdersOf(world)).toEqual({ dedicated: 0, eligible: 1, principal_id: principalId });
            yield* world.admin.unsafe(
              `update core.access_workload_bindings set status = 'revoked', revoked_at = now()
            where tenant_id = $1 and principal_id = $2 and workload_key = 'core.media.module-ingest'`,
              [world.tenantId, principalId],
            );
            observeHolders(ctx, 'revoked history', 1, yield* holdersOf(world));
            yield* world.admin.unsafe("update core.tenants set status = 'suspended' where tenant_id = $1", [
              world.tenantId,
            ]);
            observeHolders(ctx, 'suspended tenant', 0, yield* holdersOf(world));
          }),
        ),
    );

    suite.effect(
      'one active system principal bound to this key alone records proven corruption as failed, and nothing is logged as unrecorded',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* exactEnrolmentRecords() {
              const logs: string[] = [];
              yield* world.grant(person(world, 'uploader'), uploaderCapabilities);
              yield* world.grant(person(world, 'downloader'), readerCapabilities);
              const { principalId } = yield* world.bindSystemWorkload(WORKLOAD_KEY);
              // What the operator verifies: exactly one holder, a system principal, active, bound to this key only.
              const holder = yield* holdersOf(world);
              observeHolders(ctx, 'enrolled', 1, holder);
              expect(holder.principal_id).toBe(principalId);
              expect(principalId).toMatch(/^[0-9a-f-]{36}$/u);
              const edge = yield* world.shellWithLogs((entry) => {
                logs.push(entry);
              });
              const id = yield* corruptReadyAsset(world, edge);

              observeOutcome(
                ctx,
                'corrupt download aborted',
                true,
                Exit.isFailure(yield* downloadCorrupt(edge, person(world, 'downloader'), id)),
              );
              observeOutcome(ctx, 'row with the exact enrolment', 'failed', yield* rowStateOf(world, id));
              expect(yield* recordingOf(world, principalId)).toMatchObject(committedFinding(principalId));
              observeOutcome(ctx, 'unrecorded log lines', 0, unrecordedOf(logs).length);
            }),
          ),
        ),
    );

    suite.effect(
      'a missing, service, disabled or revoked enrolment records nothing and is logged as unrecorded; the exact enrolment then records the same corruption',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* lookAlikesRecordNothing() {
              const logs: string[] = [];
              const reader = person(world, 'downloader');
              yield* world.grant(person(world, 'uploader'), uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shellWithLogs((entry) => {
                logs.push(entry);
              });
              const id = yield* corruptReadyAsset(world, edge);

              const expectUnrecorded = Effect.fn('CoreMediaE2e.expectUnrecorded')(function* expectUnrecorded(
                enrolment: string,
                expectedLogLines: number,
              ) {
                const aborted = Exit.isFailure(yield* downloadCorrupt(edge, reader, id));
                observeOutcome(ctx, `${enrolment}, corrupt download aborted`, true, aborted);
                // The client still saw the abort; the asset is untouched and the operator can read why.
                observeOutcome(ctx, `${enrolment}, row`, 'ready', yield* rowStateOf(world, id));
                const lines = unrecordedOf(logs);
                observeOutcome(ctx, `${enrolment}, unrecorded log lines`, expectedLogLines, lines.length);
                observeOutcome(
                  ctx,
                  `${enrolment}, log line names the refusal`,
                  true,
                  lines.at(-1)?.includes(DENIED) ?? false,
                );
              });

              // 1. Nothing enrolled.
              yield* expectUnrecorded('nothing enrolled', 1);
              // 2. A principal that is not of kind `system`. A stage accounts file `workloads` entry binds an account (a person),
              //    which the resolver refuses the same way; a service principal stands for that non-system kind here.
              yield* world.enrolSystemWorkload(WORKLOAD_KEY, world.tenantId, { kind: 'service' });
              yield* expectUnrecorded('service principal enrolled', 2);
              // 3. A system principal that is not active.
              const disabled = yield* world.enrolSystemWorkload(WORKLOAD_KEY, world.tenantId, { status: 'disabled' });
              yield* expectUnrecorded('disabled principal enrolled', 3);
              // A tenant holds one live enrolment of a workload, so each look-alike is archived before the next.
              const archive = (principalId: string) =>
                world.admin
                  .unsafe(`update core.principals set status = 'archived' where tenant_id = $1 and principal_id = $2`, [
                    world.tenantId,
                    principalId,
                  ])
                  .pipe(Effect.orDie);
              yield* archive(disabled.principalId);
              // 4. A system principal whose binding was revoked.
              const revoked = yield* world.enrolSystemWorkload(WORKLOAD_KEY, world.tenantId);
              yield* world.admin
                .unsafe(
                  `update core.access_workload_bindings set status = 'revoked', revoked_at = now()
                    where tenant_id = $1 and principal_id = $2`,
                  [world.tenantId, revoked.principalId],
                )
                .pipe(Effect.orDie);
              yield* expectUnrecorded('revoked binding', 4);
              yield* archive(revoked.principalId);

              // The exact enrolment: the next download of the same asset records the same corruption.
              yield* world.enrolSystemWorkload(WORKLOAD_KEY, world.tenantId);
              const recordedAbort = Exit.isFailure(yield* downloadCorrupt(edge, reader, id));
              observeOutcome(ctx, 'exact enrolment afterwards, corrupt download aborted', true, recordedAbort);
              observeOutcome(ctx, 'exact enrolment afterwards, row', 'failed', yield* rowStateOf(world, id));
              observeOutcome(ctx, 'exact enrolment afterwards, unrecorded log lines', 4, unrecordedOf(logs).length);
            }),
          ),
        ),
    );

    suite.effect('two admitted downloads of the same corrupt object abort with one finding and a prior commit', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* concurrentReads() {
            const { faults } = yield* requireFaultInjection(ctx, world);
            const logs: string[] = [];
            const reader = person(world, 'downloader');
            yield* world.grant(person(world, 'uploader'), uploaderCapabilities);
            yield* world.grant(reader, readerCapabilities);
            const { principalId } = yield* world.bindSystemWorkload(WORKLOAD_KEY);
            const edge = yield* world.shellWithLogs((entry) => {
              logs.push(entry);
            });
            const id = yield* corruptReadyAsset(world, edge);
            const { storageKey } = yield* verifiableRowOf(world, id);
            const first = yield* holdDownload(faults, edge, reader, id, storageKey);
            const second = yield* holdDownload(faults, edge, reader, id, storageKey);
            expect(yield* rowStateOf(world, id)).toBe('ready');
            observeOutcome(ctx, 'first download aborted', true, Exit.isFailure(yield* first.finish));
            observeOutcome(ctx, 'row after first download', 'failed', yield* rowStateOf(world, id));
            observeOutcome(ctx, 'second download aborted', true, Exit.isFailure(yield* second.finish));
            expect(yield* recordingOf(world, principalId)).toMatchObject(committedFinding(principalId));
            observeOutcome(ctx, 'unrecorded log lines', 0, unrecordedOf(logs).length);
            const commits = logs.filter(
              (line) => line.includes('already_committed') && line.includes(mediaRecoveryRef(storageKey)),
            );
            observeOutcome(ctx, 'prior commit log lines', 1, commits.length);
            observeOutcome(ctx, 'fresh download after both aborts', 409, (yield* downloadOf(edge, reader, id)).status);
          }),
        ),
      ),
    );

    suite.effect(
      'a refused write of the verdict aborts the transfer, leaves the asset ready and logs one safe unrecorded line; the next download records the same corruption (CONTROLLED FAULT INJECTION: a trigger refuses the failed write)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* refusedVerdictWrite() {
              const logs: string[] = [];
              const reader = person(world, 'downloader');
              const asker = person(world, 'currentOnly');
              yield* world.grant(person(world, 'uploader'), uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              yield* world.grant(asker, [MEDIA_CAPABILITIES.current]);
              // The enrolment is the exact one, so only the write itself can fail.
              const { principalId } = yield* world.bindSystemWorkload(WORKLOAD_KEY);
              observeHolders(ctx, 'refused write', 1, yield* holdersOf(world));
              const edge = yield* world.shellWithLogs((entry) => {
                logs.push(entry);
              });
              const id = yield* corruptReadyAsset(world, edge);
              const sealed = yield* verifiableRowOf(world, id);

              const finding = yield* findingOf(world, id);
              const failedRead = yield* refusedDownload(world, edge, reader, id);
              const refused = Exit.isFailure(failedRead);
              expect(yield* verifiableRowOf(world, id)).toEqual(sealed);
              const pending = yield* recordingOf(world, principalId);
              expect(pending).toMatchObject({ audit_actor: null, finding: null, status: 'received' });

              observeOutcome(ctx, 'refused write, corrupt download aborted', true, refused);
              observeOutcome(ctx, 'refused write, row', 'ready', yield* rowStateOf(world, id));
              const lines = unrecordedOf(logs);
              observeOutcome(ctx, 'refused write, unrecorded log lines', 1, lines.length);
              const [line = ''] = lines;
              expect(line).toContain(mediaRecoveryRef(sealed.storageKey));
              observeOutcome(ctx, 'refused write, log line names a denied enrolment', false, line.includes(DENIED));
              observeOutcome(
                ctx,
                'refused write, log line names the failure',
                true,
                line.includes('failure') && line.includes('MediaUnavailable'),
              );
              const events = logs.filter(
                (entry) => entry.includes('core.media.recovery') && entry.includes('unresolved'),
              );
              expect(events).toHaveLength(1);
              const [event = ''] = events;
              expect(event).toContain('integrity');
              expect(event).toContain(mediaRecoveryRef(sealed.storageKey));
              expect(event).toContain('MediaUnavailable');
              const pin = yield* needed(sealed.storageObjectVersionRef ?? undefined, 'confirmed pin');
              const secrets = [
                sealed.storageKey,
                sealed.contentSha256,
                finding.observed.contentSha256,
                pin,
                id,
                'D20_REFUSED_UPDATE',
              ];
              observeOutcome(
                ctx,
                'refused write, warning or recovery event leaks details',
                false,
                secrets.some((secret) => (event + line).includes(secret)),
              );

              // The database accepts the write again: the same request records the same corruption, with no other writer.
              const recorded = Exit.isFailure(yield* downloadCorrupt(edge, reader, id));
              observeOutcome(ctx, 'write accepted again, corrupt download aborted', true, recorded);
              observeOutcome(ctx, 'write accepted again, row', 'failed', yield* rowStateOf(world, id));
              observeOutcome(ctx, 'write accepted again, unrecorded log lines', 1, unrecordedOf(logs).length);
              expect(yield* recordingOf(world, principalId)).toEqual({ ...pending, ...committedFinding(principalId) });
              expect(yield* verifiableRowOf(world, id)).toEqual({ ...sealed, processingStatus: 'failed' });
              expect((yield* downloadOf(edge, reader, id)).status).toBe(409);
              const current = yield* currentOf(world, asker, [refOf(world.tenantId, id)]);
              observeOutcomes(
                ctx,
                'write accepted again, Current',
                ['CURRENT_UNVERIFIED'],
                current.entries.map(({ kind }) => kind),
              );
            }),
          ),
        ),
    );

    suite.effect(
      'a tenant administrator enrolls the integrity principal through the real ENROLL Action, with no module state and no installed contract, and the Shell then records proven corruption as failed',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* enrolledThroughTheAction() {
              const logs: string[] = [];
              const owner = person(world, 'owner');
              const reader = person(world, 'downloader');
              yield* world.grant(person(world, 'uploader'), uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              yield* world.grant(person(world, 'currentOnly'), [MEDIA_CAPABILITIES.current]);

              // Nothing is installed for core.media: an empty installed catalog and, below, no module state of the tenant.
              const moduleStates = (moduleKey: string) =>
                world.admin
                  .unsafe<{ readonly state: string }>(
                    'select state from core.tenant_module_states where tenant_id = $1 and module_key = $2',
                    [world.tenantId, moduleKey],
                  )
                  .pipe(Effect.orDie);
              // The stage install derives an active module state for every Core module; the enrollment must not need it, so
              // the privileged identity removes it, as a tenant that never had one would be.
              const installed = yield* moduleStates('core.media');
              observeOutcomes(
                ctx,
                'module state before removal',
                ['active'],
                installed.map(({ state }) => state),
              );
              yield* world.admin
                .unsafe('delete from core.tenant_module_states where tenant_id = $1 and module_key = $2', [
                  world.tenantId,
                  'core.media',
                ])
                .pipe(Effect.orDie);
              observeOutcome(ctx, 'module states after removal', 0, (yield* moduleStates('core.media')).length);
              observeHolders(ctx, 'before enrolment', 0, yield* holdersOf(world));
              // A person who is not an administrator holds no enrollment capability and cannot enrol.
              const asUploader = yield* Effect.flip(
                enrolAs(
                  world,
                  person(world, 'uploader'),
                  { _tag: 'ENROLL', workloadKey: WORKLOAD_KEY },
                  'enrol-denied',
                ),
              );
              observeOutcome(
                ctx,
                'ENROLL by a person who is not an administrator',
                true,
                Predicate.isTagged(asUploader, 'ActionPermissionDenied'),
              );
              observeHolders(ctx, 'after the refused ENROLL', 0, yield* holdersOf(world));

              // The administrator enrols: one system principal, bound to this key alone, and still no module state.
              const answer = yield* enrolAs(world, owner, { _tag: 'ENROLL', workloadKey: WORKLOAD_KEY }, 'enrol-1');
              const holders = yield* holdersOf(world);
              const enrolled = yield* needed((yield* bindingsOf(world))[0], 'enrolled binding');
              observeOutcome(ctx, 'ENROLL by a tenant administrator', true, Predicate.isTagged(answer, 'ENROLLED'));
              observeOutcome(
                ctx,
                'ENROLL answer names the module, key and persisted binding',
                true,
                Predicate.isTagged(answer, 'ENROLLED') &&
                  answer.moduleKey === 'core.media' &&
                  answer.workloadKey === WORKLOAD_KEY &&
                  answer.principalId === enrolled.principal_id &&
                  answer.bindingIncarnation === enrolled.binding_incarnation,
              );
              expect(answer).toMatchObject({
                bindingIncarnation: enrolled.binding_incarnation,
                moduleKey: 'core.media',
                principalId: enrolled.principal_id,
                workloadKey: WORKLOAD_KEY,
              });
              observeHolders(ctx, 'after ENROLL', 1, holders);
              observeOutcome(ctx, 'module states after ENROLL', 0, (yield* moduleStates('core.media')).length);
              // A key under core.media that Core does not declare is refused.
              const undeclared = yield* Effect.flip(
                enrolAs(world, owner, { _tag: 'ENROLL', workloadKey: 'core.media.other' }, 'enrol-other'),
              );
              observeOutcome(
                ctx,
                'ENROLL of an undeclared key',
                true,
                Predicate.isTagged(undeclared, 'IdentityTargetInvalidError'),
              );

              // The Shell then records proven corruption through that principal.
              const edge = yield* world.shellWithLogs((entry) => {
                logs.push(entry);
              });
              const id = yield* corruptReadyAsset(world, edge);
              const aborted = Exit.isFailure(yield* downloadCorrupt(edge, reader, id));
              observeOutcome(ctx, 'corrupt download aborted', true, aborted);
              observeOutcome(ctx, 'row with the enrolled principal', 'failed', yield* rowStateOf(world, id));
              const actor = yield* needed(enrolled.principal_id ?? undefined, 'dedicated principal');
              expect(yield* recordingOf(world, actor)).toMatchObject(committedFinding(actor));
              observeOutcome(ctx, 'unrecorded log lines', 0, unrecordedOf(logs).length);
              // Current no longer vouches for the closed asset.
              const current = yield* currentOf(world, person(world, 'currentOnly'), [refOf(world.tenantId, id)]);
              observeOutcomes(
                ctx,
                'Current of the closed asset',
                ['CURRENT_UNVERIFIED'],
                current.entries.map(({ kind }) => kind),
              );
            }),
          ),
        ),
    );

    suite.effect(
      'the enrolled integrity principal of one tenant is refused the asset of another tenant, even with a genuine finding: nothing is recorded in either tenant, and the same principal still records its own',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* enrolmentStaysInItsTenant() {
              const uploader = person(world, 'uploader');
              const foreignOwner = yield* needed(world.foreign.get('owner'), 'foreign owner');
              yield* world.grant(uploader, uploaderCapabilities);
              const { principal } = yield* world.bindSystemWorkload(WORKLOAD_KEY);
              const edge = yield* world.shell;

              // This tenant's asset is corrupt, and the verified read produces the one finding the Action accepts.
              const ownId = yield* corruptReadyAsset(world, edge);
              const finding = yield* findingOf(world, ownId);

              // Another tenant's asset, uploaded by that tenant's own owner through the real routes: ready, untouched.
              const foreignBytes = patternBytes(4099);
              const foreignId = (yield* reserve(world, foreignOwner, foreignBytes, { idempotencyKey: 'foreign-1' }))
                .mediaAssetRef.resourceId;
              observeOutcome(
                ctx,
                'other tenant byte upload',
                200,
                (yield* putBytes(edge, foreignOwner, foreignId, foreignBytes)).status,
              );
              const observeForeign = Effect.fn('CoreMediaE2e.observeForeign')(function* observeForeign(label: string) {
                const found = yield* foreignObservation(world, foreignOwner.tenantId, foreignId);
                observeOutcome(ctx, `${label}, other tenant row`, 'ready', found.status ?? 'MISSING');
                observeOutcome(ctx, `${label}, integrity Action runs there`, 0, found.invocations);
              });
              yield* observeForeign('before any finding');

              const recordFor = (mediaAssetRef: ReturnType<typeof refOf>, key: string) =>
                failureTagOf(
                  world.actions
                    .runAction({
                      payload: { mediaAssetRef },
                      principal,
                      registration: recordAssetIntegrityFailureAction,
                      transport: { correlationId: `e2e-integrity-${key}`, idempotencyKey: key },
                    })
                    .pipe(Effect.provideService(ProvenMediaIntegrityFinding, finding)),
                );

              // Naming the other tenant in the reference, or its asset id under this tenant: both are "not found".
              observeOutcome(
                ctx,
                'finding for a foreign tenant reference',
                'MediaAssetNotFound',
                yield* recordFor(refOf(foreignOwner.tenantId, foreignId), 'foreign-ref'),
              );
              observeOutcome(
                ctx,
                'finding for a foreign asset id under this tenant',
                'MediaAssetNotFound',
                yield* recordFor(refOf(world.tenantId, foreignId), 'foreign-id-own-tenant'),
              );
              yield* observeForeign('after the refusals');
              observeOutcome(ctx, 'own row after the refusals', 'ready', yield* rowStateOf(world, ownId));

              // The refusal is the tenant bound, not a broken principal: the same call for its own asset records it.
              observeOutcome(
                ctx,
                'failure tag of the finding for its own asset',
                'none',
                yield* recordFor(refOf(world.tenantId, ownId), 'own-asset'),
              );
              observeOutcome(ctx, 'own row after its finding', 'failed', yield* rowStateOf(world, ownId));
              yield* observeForeign('after the own finding');
            }),
          ),
        ),
    );
  },
);
