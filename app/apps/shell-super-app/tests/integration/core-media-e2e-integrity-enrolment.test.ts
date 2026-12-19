import { NodeCrypto } from '@effect/platform-node';
import { Effect, Exit, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { ProvenMediaIntegrityFinding } from '../../../../packages/core-runtime/src/media/integrity-contract.ts';
import { verifyReadyMediaAsset } from '../../../../packages/core-runtime/src/media/verified-read.ts';
import { changeSystemWorkloadEnrollmentAction } from '../../../../packages/core-runtime/src/modules/actions/change-system-workload-enrollment.action.ts';
import { recordAssetIntegrityFailureAction } from '../../../../packages/core-runtime/src/modules/actions/record-asset-integrity-failure.action.ts';
import {
  InstalledModuleCatalogService,
  buildInstalledModuleCatalog,
} from '../../../../packages/core-runtime/src/modules/catalog.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, principalOf, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import {
  currentOf,
  failureTagOf,
  needed,
  patternBytes,
  putBytes,
  refOf,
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
 * Shell then closes proven corruption as `failed`. Anything else (no principal, a principal that is not of kind `system`,
 * a disabled principal, a revoked binding) records nothing, leaves the asset `ready` and is written to the log as
 * `core.media.integrity.unrecorded` with the refusal; enrolling the exact principal afterwards records the very same
 * corruption on the next download. A stage accounts file `workloads` entry binds an account (a person), which is such a
 * non-`system` principal; the suite stands a service principal in for it.
 *
 * Most scenarios here enrol with a fixture's SQL (`enrolSystemWorkload`), the way every other end-to-end proof enrols
 * its workload: they prove what the Shell does with an enrolment. The last scenario proves how an operator creates one:
 * the tenant's owner (a tenant administrator holding every capability) runs the real Core Action
 * `core.identity.change-system-workload-enrollment` for module `core.media` and workload `core.media.integrity`
 * through the world's Action runtime and the real access gate, with NO `tenant_module_states` row and NO installed
 * contract for `core.media` (Core declares its own system modules in `core-system-workloads.ts`), and the Shell then
 * records proven corruption as `failed`.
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
const downloadCorrupt = (edge: Effect.Success<MediaE2eWorld['shell']>, reader: E2eActor, id: string) =>
  edge.open({ actor: reader, method: 'GET', path: `/core/media/assets/${id}/content` }).pipe(
    Effect.flatMap((response) =>
      Effect.exit(
        Effect.tryPromise({
          catch: () => 'transfer ended without a clean end' as const,
          try: async () => new Uint8Array(await response.arrayBuffer()),
        }),
      ),
    ),
  );

/** What an operator verifies: the principals bound to the key in the tenant, with their kind and status. */
const holdersOf = (world: MediaE2eWorld) =>
  world.admin
    .unsafe<{
      readonly binding_status: string;
      readonly bound_keys: string;
      readonly kind: string;
      readonly principal_status: string;
    }>(
      `select p.kind, p.status as principal_status, b.status as binding_status,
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
      readonly processing_status: 'ready';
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

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end: the enrolment of the integrity workload principal (#1428)',
  (suite) => {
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
              expect(yield* holdersOf(world)).toEqual([
                { binding_status: 'active', bound_keys: WORKLOAD_KEY, kind: 'system', principal_status: 'active' },
              ]);
              expect(principalId).toMatch(/^[0-9a-f-]{36}$/u);
              const edge = yield* world.shellWithLogs((entry) => {
                logs.push(entry);
              });
              const id = yield* corruptReadyAsset(world, edge);

              expect(Exit.isFailure(yield* downloadCorrupt(edge, person(world, 'downloader'), id))).toBe(true);
              expect((yield* rowOf(world, id))?.processing_status).toBe('failed');
              expect(unrecordedOf(logs)).toEqual([]);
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
                expectedLogLines: number,
              ) {
                expect(Exit.isFailure(yield* downloadCorrupt(edge, reader, id))).toBe(true);
                // The client still saw the abort; the asset is untouched and the operator can read why.
                expect((yield* rowOf(world, id))?.processing_status).toBe('ready');
                const lines = unrecordedOf(logs);
                expect(lines).toHaveLength(expectedLogLines);
                expect(lines.at(-1)).toContain(DENIED);
              });

              // 1. Nothing enrolled.
              yield* expectUnrecorded(1);
              // 2. A principal that is not of kind `system`. A stage accounts file `workloads` entry binds an account (a person),
              //    which the resolver refuses the same way; a service principal stands for that non-system kind here.
              yield* world.enrolSystemWorkload(WORKLOAD_KEY, world.tenantId, { kind: 'service' });
              yield* expectUnrecorded(2);
              // 3. A system principal that is not active.
              const disabled = yield* world.enrolSystemWorkload(WORKLOAD_KEY, world.tenantId, { status: 'disabled' });
              yield* expectUnrecorded(3);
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
              yield* expectUnrecorded(4);
              yield* archive(revoked.principalId);

              // The exact enrolment: the next download of the same asset records the same corruption.
              yield* world.enrolSystemWorkload(WORKLOAD_KEY, world.tenantId);
              expect(Exit.isFailure(yield* downloadCorrupt(edge, reader, id))).toBe(true);
              expect((yield* rowOf(world, id))?.processing_status).toBe('failed');
              expect(unrecordedOf(logs)).toHaveLength(4);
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
              expect(yield* moduleStates('core.media')).toEqual([{ state: 'active' }]);
              yield* world.admin
                .unsafe('delete from core.tenant_module_states where tenant_id = $1 and module_key = $2', [
                  world.tenantId,
                  'core.media',
                ])
                .pipe(Effect.orDie);
              expect(yield* moduleStates('core.media')).toEqual([]);
              expect(yield* holdersOf(world)).toEqual([]);
              // A person who is not an administrator holds no enrollment capability and cannot enrol.
              const asUploader = yield* Effect.flip(
                enrolAs(
                  world,
                  person(world, 'uploader'),
                  { _tag: 'ENROLL', workloadKey: WORKLOAD_KEY },
                  'enrol-denied',
                ),
              );
              expect(Predicate.isTagged(asUploader, 'ActionPermissionDenied')).toBe(true);
              expect(yield* holdersOf(world)).toEqual([]);

              // The administrator enrols: one system principal, bound to this key alone, and still no module state.
              const answer = yield* enrolAs(world, owner, { _tag: 'ENROLL', workloadKey: WORKLOAD_KEY }, 'enrol-1');
              expect(Predicate.isTagged(answer, 'ENROLLED')).toBe(true);
              expect(answer).toMatchObject({ moduleKey: 'core.media', pending: [], workloadKey: WORKLOAD_KEY });
              expect(yield* holdersOf(world)).toEqual([
                { binding_status: 'active', bound_keys: WORKLOAD_KEY, kind: 'system', principal_status: 'active' },
              ]);
              expect(yield* moduleStates('core.media')).toEqual([]);
              // A key under core.media that Core does not declare is refused.
              const undeclared = yield* Effect.flip(
                enrolAs(world, owner, { _tag: 'ENROLL', workloadKey: 'core.media.other' }, 'enrol-other'),
              );
              expect(Predicate.isTagged(undeclared, 'IdentityTargetInvalidError')).toBe(true);

              // The Shell then records proven corruption through that principal.
              const edge = yield* world.shellWithLogs((entry) => {
                logs.push(entry);
              });
              const id = yield* corruptReadyAsset(world, edge);
              expect(Exit.isFailure(yield* downloadCorrupt(edge, reader, id))).toBe(true);
              expect((yield* rowOf(world, id))?.processing_status).toBe('failed');
              expect(unrecordedOf(logs)).toEqual([]);
              // Current no longer vouches for the closed asset.
              const current = yield* currentOf(world, person(world, 'currentOnly'), [refOf(world.tenantId, id)]);
              expect(current.entries.map(({ kind }) => kind)).toEqual(['CURRENT_UNVERIFIED']);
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
              expect((yield* putBytes(edge, foreignOwner, foreignId, foreignBytes)).status).toBe(200);
              const foreignBefore = yield* foreignObservation(world, foreignOwner.tenantId, foreignId);
              expect(foreignBefore).toEqual({ invocations: 0, status: 'ready' });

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
              expect(yield* recordFor(refOf(foreignOwner.tenantId, foreignId), 'foreign-ref')).toBe(
                'MediaAssetNotFound',
              );
              expect(yield* recordFor(refOf(world.tenantId, foreignId), 'foreign-id-own-tenant')).toBe(
                'MediaAssetNotFound',
              );
              expect(yield* foreignObservation(world, foreignOwner.tenantId, foreignId)).toEqual(foreignBefore);
              expect((yield* rowOf(world, ownId))?.processing_status).toBe('ready');

              // The refusal is the tenant bound, not a broken principal: the same call for its own asset records it.
              expect(yield* recordFor(refOf(world.tenantId, ownId), 'own-asset')).toBe('none');
              expect((yield* rowOf(world, ownId))?.processing_status).toBe('failed');
              expect(yield* foreignObservation(world, foreignOwner.tenantId, foreignId)).toEqual(foreignBefore);
            }),
          ),
        ),
    );
  },
);
