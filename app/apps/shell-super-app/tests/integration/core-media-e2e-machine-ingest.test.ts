import { NodeCrypto } from '@effect/platform-node';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ConfigProvider, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it, rs } from 'effect-rstest';

import { observeContent, observeOutcome } from '../../../../scripts/integration/support/core-media-observations.mts';
import type { EvidenceContext } from '../../../../scripts/integration/support/core-media-observations.mts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import {
  changeCoreMediaIngestEnrollment,
  changeCoreMediaOwnUploadMetadataEnrollment,
} from '../../../../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { deriveMediaStorageKey } from '../../../../packages/core-runtime/src/media/storage-key.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { MediaE2eWorld, ShellEdge } from '../support/core-media-e2e-fixture.ts';
import {
  bytesOf,
  digestOf,
  downloadOf,
  needed,
  reservationPayload,
  rowOf,
  refOf,
  rowsOf,
  textOf,
} from '../support/core-media-e2e-steps.ts';

// Real Better Auth key verification, native Core binding/workload checks, PostgreSQL and S3 emulator.
// Workloads are granted and ended by the operator enrollment the `core-media-integration` command runs.
// The only authentication double is the existing fixture's person session, used as the no-fallback control.
const platformWithBindings = (bindings = '[]') => ({
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime: (...args: Parameters<typeof makeShellAuthenticationApiRuntime>) =>
    makeShellAuthenticationApiRuntime(
      args[0],
      args[1],
      args[2],
      args[3],
      args[4],
      args[5],
      args[6],
      args[7],
      args[8],
      args[9],
      args[10],
      args[11],
      ConfigProvider.layer(ConfigProvider.fromUnknown({ ONTOS_GATEWAY_MODULE_BINDINGS: bindings })),
    ),
});
const platform = platformWithBindings();

interface Machine {
  readonly principalId: string;
  readonly tenantId: string;
}

/** The operator's grant or end of one Core Media workload, over the administrative connection as the command runs it. */
const enrol = Effect.fn('MediaMachineE2e.enrol')(function* enrol(
  world: MediaE2eWorld,
  change: typeof changeCoreMediaIngestEnrollment,
  { principalId, tenantId }: Machine,
  action: 'register' | 'revoke' = 'register',
) {
  const database = yield* makeTestDatabaseFromClient(world.admin, coreRelations);
  const subject = { operator: 'core-media-e2e', principalId, reason: 'Core Media machine ingress E2E', tenantId };
  yield* change(
    database,
    action === 'register' ? { ...subject, action, rebindRevoked: false } : { ...subject, action },
  ).pipe(Effect.provide(NodeCrypto.layer));
});

/** The provider's row of one managed key, holding only the digest of the key; `expiresAt` is a SQL expression. */
const writeKey = (
  world: MediaE2eWorld,
  { key, keyId }: { readonly key: string; readonly keyId: string },
  expiresAt = 'null',
) =>
  world.admin.unsafe(
    `insert into auth.apikey
       (id, config_id, reference_id, key, enabled, rate_limit_enabled, expires_at, created_at, updated_at)
     values ($1, 'default', $1, $2, true, false, ${expiresAt}, now(), now())
     on conflict (id) do update set expires_at = excluded.expires_at`,
    [keyId, Buffer.from(digestOf(bytesOf(key)), 'hex').toString('base64url')],
  );

const bindKey = Effect.fn('MediaMachineE2e.bindKey')(function* bindKey(
  world: MediaE2eWorld,
  name: string,
  tenantId = world.tenantId,
  kind: 'service' | 'integration' = 'integration',
  existingPrincipalId?: string,
) {
  const key = `d20-machine-${name}-`.padEnd(48, '0');
  const keyId = `machine-${name}`;
  const principalId =
    existingPrincipalId ??
    (yield* SecureRandom.SecureRandom.pipe(
      Effect.flatMap((random) => random.uuidV4()),
      Effect.provide(NodeCrypto.layer),
    ));
  if (existingPrincipalId === undefined) {
    yield* world.admin.unsafe(
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
       values ($1::uuid, $2::uuid, $3, $4, 'active')`,
      [principalId, tenantId, kind, keyId],
    );
  }
  yield* world.admin.unsafe(
    `insert into auth."user" (id, name, email, email_verified, created_at, updated_at)
     values ($1, $1, $1 || '@example.invalid', true, now(), now())`,
    [keyId],
  );
  yield* writeKey(world, { key, keyId });
  yield* world.admin.unsafe(
    `insert into core.principal_auth_bindings
      (tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
     values ($1::uuid, $2::uuid, $3, 'better_auth', 'api_key', $4, 'active')`,
    [tenantId, principalId, STAFF_AUTHENTICATION_NAMESPACE_ID, keyId],
  );
  // A given principal is a person: the operator enrollment takes no human, so it gets a key and no workload.
  if (existingPrincipalId === undefined) {
    yield* enrol(world, changeCoreMediaIngestEnrollment, { principalId, tenantId });
  }
  return { key, keyId, principalId, tenantId };
});
/** Everything Core recorded for one principal, as counts per kind: what one request added is the difference of two. */
const recordedFor = (world: MediaE2eWorld, principalId: string) =>
  world.admin
    .unsafe<{ readonly entry: string; readonly total: number }>(
      `select entry, count(*)::int as total from (
         select 'invocation ' || action_key || ' ' || status as entry
           from core.action_invocations where principal_id = $1::uuid
         union all
         select 'audit ' || event_type || ' ' || outcome from core.audit_events where principal_id = $1::uuid
         union all
         select 'data access ' || access_kind from core.data_access_events where principal_id = $1::uuid
       ) recorded group by entry`,
      [principalId],
    )
    .pipe(Effect.map((rows) => new Map(rows.map(({ entry, total }) => [entry, total]))));

const addedSince = (before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>) =>
  Object.fromEntries(
    [...new Set([...before.keys(), ...after.keys()])]
      .map((entry) => [entry, (after.get(entry) ?? 0) - (before.get(entry) ?? 0)] as const)
      .filter(([, added]) => added !== 0),
  );

/** What Core recorded for one request: every expected entry with its count, and no entry beyond them. */
const observeRecorded = (
  ctx: EvidenceContext,
  label: string,
  expected: Readonly<Record<string, number>>,
  added: Readonly<Record<string, number>>,
) => {
  observeOutcome(ctx, `${label}, kinds recorded`, Object.keys(expected).length, Object.keys(added).length);
  for (const [entry, total] of Object.entries(expected)) {
    observeOutcome(ctx, `${label}, ${entry.replaceAll('.', ' ')}`, total, added[entry] ?? 0);
  }
};

const ReservationSchema = Schema.fromJsonString(
  Schema.Struct({
    mediaAssetRef: Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('MediaAssetId')) }),
    processingStatus: Schema.Literal('uploaded'),
  }),
);
const idOf = (response: { readonly bytes: Uint8Array }) =>
  Schema.decodeUnknownEffect(ReservationSchema)(textOf(response.bytes)).pipe(
    Effect.map((reservation) => reservation.mediaAssetRef.resourceId),
    Effect.orDie,
  );

/** The four machine ingress requests of one key, the same way every time they are sent. */
const machineRequests = (
  edge: ShellEdge,
  { key, tenantId }: { readonly key: string; readonly tenantId: string },
  extra: Readonly<Record<string, string>> = {},
) => {
  const action = (name: 'confirm-asset' | 'upload-asset', body: string, attempt: string) =>
    edge.request({
      body,
      headers: {
        'content-type': 'application/json',
        'idempotency-key': `${name}-${attempt}`,
        'x-api-key': key,
        ...extra,
      },
      method: 'POST',
      path: `/core/actions/${name}`,
    });
  return {
    confirm: (id: string, attempt: string) =>
      action('confirm-asset', JSON.stringify({ mediaAssetRef: refOf(tenantId, id) }), attempt),
    metadata: (id: string) =>
      edge.request({
        body: JSON.stringify({ mediaAssetRef: refOf(tenantId, id) }),
        headers: { 'content-type': 'application/json', 'x-api-key': key, ...extra },
        method: 'POST',
        path: '/core/reads/asset-metadata',
      }),
    put: (id: string, bytes: Uint8Array<ArrayBuffer>) =>
      edge.request({
        body: bytes,
        headers: { 'x-api-key': key, ...extra },
        method: 'PUT',
        path: `/core/media/assets/${id}/bytes`,
      }),
    reserve: (bytes: Uint8Array, attempt: string) =>
      action('upload-asset', JSON.stringify({ ...reservationPayload(bytes), ingestionSource: 'integration' }), attempt),
  };
};

const ReadyMetadataSchema = Schema.fromJsonString(
  Schema.Struct({
    byteSize: Schema.Number,
    contentSha256: Schema.String,
    contentVerified: Schema.Literal(true),
    processingStatus: Schema.Literal('ready'),
  }),
);
/** The size and SHA-256 a sealed asset's metadata reports are those of the bytes the machine sent. */
const observeReadyMetadata = Effect.fn('MediaMachineE2e.observeReadyMetadata')(function* observeReady(
  ctx: EvidenceContext,
  label: string,
  bytes: Uint8Array,
  answer: { readonly bytes: Uint8Array; readonly status: number },
) {
  observeOutcome(ctx, label, 200, answer.status);
  const metadata = yield* Schema.decodeUnknownEffect(ReadyMetadataSchema)(textOf(answer.bytes)).pipe(Effect.orDie);
  observeContent(ctx, `${label}, reported content`, bytes, {
    byteSize: metadata.byteSize,
    sha256: metadata.contentSha256,
  });
});

const PendingMetadataSchema = Schema.fromJsonString(
  Schema.Struct({ contentVerified: Schema.Literal(false), processingStatus: Schema.Literal('uploaded') }),
);
/** Before sealing the answer states no size or digest; the row holds the declared ones, which must be the bytes'. */
const observePendingMetadata = Effect.fn('MediaMachineE2e.observePendingMetadata')(function* observePending(
  ctx: EvidenceContext,
  label: string,
  bytes: Uint8Array,
  answer: { readonly bytes: Uint8Array; readonly status: number },
  world: MediaE2eWorld,
  id: string,
) {
  observeOutcome(ctx, label, 200, answer.status);
  yield* Schema.decodeUnknownEffect(PendingMetadataSchema)(textOf(answer.bytes)).pipe(Effect.orDie);
  observeOutcome(
    ctx,
    `${label}, states no size or digest`,
    false,
    /byteSize|contentSha256/u.test(textOf(answer.bytes)),
  );
  const row = yield* rowOf(world, id);
  observeContent(ctx, `${label}, declared content`, bytes, {
    byteSize: Number(row?.byte_size),
    sha256: row?.content_sha256 ?? '',
  });
});

const storedStateOf = (world: MediaE2eWorld, id: string) =>
  world.storage
    .stat(deriveMediaStorageKey({ mediaAssetId: id, tenantId: world.tenantId }))
    .pipe(Effect.match({ onFailure: (failure) => failure._tag, onSuccess: () => 'ObjectStored' as const }));

/** CONTROLLED FAULT INJECTION: a trigger refuses the ready write, so the PUT stores the bytes and leaves the row. */
const strandUploaded = Effect.fn('MediaMachineE2e.strandUploaded')(function* strandUploaded(
  world: MediaE2eWorld,
  send: Effect.Effect<{ readonly status: number }>,
  id: string,
  ctx: EvidenceContext,
) {
  yield* world.admin.unsafe(
    `create function core.d20_machine_refuse_ready() returns trigger language plpgsql as $$ begin raise exception 'controlled fault: the ready write is refused'; end $$`,
  );
  yield* world.admin.unsafe(
    `create trigger d20_machine_refuse_ready before update on core.media_assets for each row when (new.processing_status = 'ready') execute function core.d20_machine_refuse_ready()`,
  );
  const refused = yield* send;
  yield* world.admin.unsafe('drop trigger d20_machine_refuse_ready on core.media_assets');
  yield* world.admin.unsafe('drop function core.d20_machine_refuse_ready()');
  observeOutcome(ctx, 'PUT with a refused ready write', 503, refused.status);
  observeOutcome(ctx, 'stranded row status', 'uploaded', (yield* rowOf(world, id))?.processing_status ?? 'absent');
  observeOutcome(ctx, 'stranded bytes', 'ObjectStored', yield* storedStateOf(world, id));
});

/** The machine's requests to a Shell booted while the deployment states this hold; a host reads it once at boot. */
const shellBootedWith = (world: MediaE2eWorld, machine: Parameters<typeof machineRequests>[1], hold: string) =>
  Effect.acquireRelease(
    Effect.sync(() => rs.stubEnv('CORE_MEDIA_RESTORE_HOLD', hold)),
    () => Effect.sync(() => rs.unstubAllEnvs()),
  ).pipe(
    Effect.andThen(world.shell),
    Effect.map((edge) => machineRequests(edge, machine)),
  );

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media machine ingress',
  (suite) => {
    suite.effect('integration and import callers reserve and seal exact bytes through the real public ingress', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* machineUpload() {
            const edge = yield* world.shell;
            const reader = yield* needed(world.people.get('downloader'), 'downloader');
            yield* world.grant(reader, [MEDIA_CAPABILITIES.download]);
            for (const [source, kind] of [
              ['integration', 'integration'],
              ['import', 'service'],
              ['system', 'service'],
            ] as const) {
              const machine = yield* bindKey(world, source, world.tenantId, kind);
              const bytes = bytesOf(`verified machine ${source} bytes`);
              const reserved = yield* edge.request({
                body: JSON.stringify({ ...reservationPayload(bytes), ingestionSource: source }),
                headers: {
                  'content-type': 'application/json',
                  'idempotency-key': `reserve-${source}`,
                  'x-api-key': machine.key,
                },
                method: 'POST',
                path: '/core/actions/upload-asset',
              });
              observeOutcome(ctx, `${source} reserve`, 200, reserved.status);
              const id = yield* idOf(reserved);
              const beforePut = yield* recordedFor(world, machine.principalId);
              const put = yield* edge.request({
                body: bytes,
                headers: { 'x-api-key': machine.key },
                method: 'PUT',
                path: `/core/media/assets/${id}/bytes`,
              });
              observeOutcome(ctx, `${source} seal`, 200, put.status);
              observeOutcome(
                ctx,
                `${source} sealed status`,
                'ready',
                (yield* rowOf(world, id))?.processing_status ?? 'absent',
              );
              // The decision before the bytes and the sealing after them are one attempt: one invocation. The row is read
              // before the transfer and again after it, for a disposal accepted meanwhile.
              observeRecorded(
                ctx,
                `${source} seal record`,
                {
                  'audit action.executed succeeded': 1,
                  'data access read': 3,
                  'invocation core.media.confirm-asset succeeded': 1,
                },
                addedSince(beforePut, yield* recordedFor(world, machine.principalId)),
              );
              const confirmed = yield* edge.request({
                body: JSON.stringify({ mediaAssetRef: refOf(world.tenantId, id) }),
                headers: {
                  'content-type': 'application/json',
                  'idempotency-key': `confirm-${source}`,
                  'x-api-key': machine.key,
                },
                method: 'POST',
                path: '/core/actions/confirm-asset',
              });
              observeOutcome(ctx, `${source} explicit confirm`, 200, confirmed.status);

              const downloaded = yield* downloadOf(edge, reader, id);
              observeContent(ctx, `${source} stored bytes`, bytes, downloaded.bytes);
            }
          }),
        ),
      ),
    );
    suite.effect('a machine that selects a company reserves, seals, confirms and reads metadata inside it', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* machineCompany() {
            const edge = yield* world.shell;
            const machine = yield* bindKey(world, 'company');
            yield* enrol(world, changeCoreMediaOwnUploadMetadataEnrollment, machine);
            const requests = machineRequests(edge, machine, { 'x-legal-entity-id': world.legalEntityId });
            const bytes = bytesOf('bytes of the selected company');
            const reserved = yield* requests.reserve(bytes, 'company');
            observeOutcome(ctx, 'company reserve', 200, reserved.status);
            const id = yield* idOf(reserved);
            observeOutcome(ctx, 'company seal', 200, (yield* requests.put(id, bytes)).status);
            observeOutcome(ctx, 'company confirm', 200, (yield* requests.confirm(id, 'company')).status);
            const metadataRows = () =>
              world.admin.unsafe<{ readonly data_access_event_id: string; readonly legal_entity_id: string | null }>(
                `select data_access_event_id, legal_entity_id from core.data_access_events
                   where principal_id = $1::uuid and serving_module_key = 'core.media' and access_kind = 'read'`,
                [machine.principalId],
              );
            const earlier = new Set((yield* metadataRows()).map((row) => row.data_access_event_id));
            yield* observeReadyMetadata(ctx, 'company metadata', bytes, yield* requests.metadata(id));
            // The metadata read left a row of its own, and it names the company.
            const ownRows = (yield* metadataRows()).filter((row) => !earlier.has(row.data_access_event_id));
            observeOutcome(
              ctx,
              'company of the metadata read row',
              world.legalEntityId.replaceAll('-', ''),
              ownRows.map((row) => row.legal_entity_id?.replaceAll('-', '') ?? 'NONE').join('_'),
            );
            // The header took effect: the asset and everything the four requests recorded name that company.
            const companies = yield* world.admin.unsafe<{ readonly legal_entity_id: string | null }>(
              `select legal_entity_id from core.media_assets where media_asset_id = $1::uuid
               union select legal_entity_id from core.action_invocations where principal_id = $2::uuid`,
              [id, machine.principalId],
            );
            expect(companies.map((row) => row.legal_entity_id)).toEqual([world.legalEntityId]);
            observeOutcome(
              ctx,
              'asset, actions and metadata read carry the selected company only',
              true,
              companies.length === 1 && companies[0]?.legal_entity_id === world.legalEntityId,
            );
          }),
        ),
      ),
    );
    suite.effect('an explicit machine confirm settles an asset whose stored bytes were left uploaded', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* machineSettles() {
            const edge = yield* world.shell;
            const reader = yield* needed(world.people.get('downloader'), 'downloader');
            yield* world.grant(reader, [MEDIA_CAPABILITIES.download]);
            const machine = yield* bindKey(world, 'settles');
            yield* enrol(world, changeCoreMediaOwnUploadMetadataEnrollment, machine);
            const requests = machineRequests(edge, machine);
            const bytes = bytesOf('stored, not yet confirmed');
            const id = yield* idOf(yield* requests.reserve(bytes, 'settles'));
            yield* strandUploaded(world, requests.put(id, bytes), id, ctx);
            yield* observePendingMetadata(
              ctx,
              'stranded upload metadata',
              bytes,
              yield* requests.metadata(id),
              world,
              id,
            );

            const beforeConfirm = yield* recordedFor(world, machine.principalId);
            observeOutcome(ctx, 'explicit machine confirm', 200, (yield* requests.confirm(id, 'settles')).status);
            // Deciding before the read-back adds no record: the same entries a confirm left without it.
            observeRecorded(
              ctx,
              'explicit confirm record',
              {
                'audit action.executed succeeded': 1,
                'data access read': 2,
                'invocation core.media.confirm-asset succeeded': 1,
              },
              addedSince(beforeConfirm, yield* recordedFor(world, machine.principalId)),
            );
            observeOutcome(ctx, 'settled status', 'ready', (yield* rowOf(world, id))?.processing_status ?? 'absent');
            yield* observeReadyMetadata(ctx, 'settled metadata', bytes, yield* requests.metadata(id));
            observeContent(ctx, 'settled stored bytes', bytes, (yield* downloadOf(edge, reader, id)).bytes);
          }),
        ),
      ),
    );
    suite.effect('a restore hold withholds a machine own-upload metadata read until it is lifted', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* machineRestoreHold() {
            const machine = yield* bindKey(world, 'held');
            yield* enrol(world, changeCoreMediaOwnUploadMetadataEnrollment, machine);
            const before = yield* shellBootedWith(world, machine, '');
            const bytes = bytesOf('stored before the restore');
            const ready = yield* idOf(yield* before.reserve(bytes, 'held-ready'));
            observeOutcome(ctx, 'seal before the hold', 200, (yield* before.put(ready, bytes)).status);
            const pending = yield* idOf(yield* before.reserve(bytes, 'held-pending'));
            yield* observeReadyMetadata(ctx, 'metadata before the hold', bytes, yield* before.metadata(ready));

            const held = yield* shellBootedWith(world, machine, JSON.stringify([{ tenantId: world.tenantId }]));
            for (const [label, id] of [
              ['sealed', ready],
              ['pending', pending],
              ['unknown', '00000000-0000-4000-8000-000000000001'],
            ] as const) {
              const answer = yield* held.metadata(id);
              observeOutcome(ctx, `${label} metadata under a restore hold`, 503, answer.status);
              observeOutcome(
                ctx,
                `${label} answer under a restore hold states the asset`,
                false,
                textOf(answer.bytes).includes('processingStatus'),
              );
            }

            const lifted = yield* shellBootedWith(
              world,
              machine,
              JSON.stringify([{ reconciliationRef: 'restore-machine-1', tenantId: world.tenantId }]),
            );
            yield* observeReadyMetadata(ctx, 'metadata after the hold', bytes, yield* lifted.metadata(ready));
            yield* observePendingMetadata(
              ctx,
              'pending metadata after the hold',
              bytes,
              yield* lifted.metadata(pending),
              world,
              pending,
            );
          }),
        ),
      ),
    );
    suite.effect(
      'supplied keys never fall back to a session and revoked or wrong-scope callers cannot seal an asset',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* refusedMachine() {
              const edge = yield* world.shell;
              const person = yield* needed(world.people.get('uploader'), 'uploader');
              yield* world.grant(person, [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm]);
              const bytes = bytesOf('never falsely ready');
              const machine = yield* bindKey(world, 'valid');
              const reserveRequest = (key: string, extra: Readonly<Record<string, string>> = {}) =>
                edge.request({
                  actor: person,
                  body: JSON.stringify({ ...reservationPayload(bytes), ingestionSource: 'integration' }),
                  headers: {
                    'content-type': 'application/json',
                    'idempotency-key': `negative-${key}`,
                    'x-api-key': key,
                    ...extra,
                  },
                  method: 'POST',
                  path: '/core/actions/upload-asset',
                });
              const before = yield* rowsOf(world);
              for (const key of ['', 'invalid-d20-key']) {
                // The key is judged before the company it selects, so a malformed header tells an unknown key nothing.
                for (const extra of [{}, { 'x-legal-entity-id': 'invalid-company' }]) {
                  const refused = yield* reserveRequest(key, extra);
                  observeOutcome(ctx, 'invalid key with valid session', 401, refused.status);
                  expect(refused.headers.get('www-authenticate')).toBe('ApiKey realm="ontos-gateway"');
                  expect(textOf(refused.bytes)).toContain('A valid API key is required.');
                  observeOutcome(
                    ctx,
                    'invalid key is told of a Shell session',
                    false,
                    textOf(refused.bytes).includes('Shell session'),
                  );
                }
              }
              // A caller without any key is a session caller and is answered as before.
              const anonymous = yield* edge.request({
                body: JSON.stringify({ ...reservationPayload(bytes), ingestionSource: 'user' }),
                headers: { 'content-type': 'application/json', 'idempotency-key': 'negative-anonymous' },
                method: 'POST',
                path: '/core/actions/upload-asset',
              });
              observeOutcome(ctx, 'anonymous reserve', 401, anonymous.status);
              expect(anonymous.headers.get('www-authenticate')).toBe(
                'Bearer realm="ontos-gateway", error="invalid_token"',
              );
              expect(textOf(anonymous.bytes)).toContain('A valid Shell session is required.');
              observeOutcome(
                ctx,
                'assets added by refused reservations',
                0,
                (yield* rowsOf(world)).length - before.length,
              );
              observeOutcome(
                ctx,
                'malformed company of a valid key',
                422,
                (yield* reserveRequest(machine.key, { 'x-legal-entity-id': 'invalid-company' })).status,
              );
              const reservation = yield* reserveRequest(machine.key);
              observeOutcome(ctx, 'valid key reserve', 200, reservation.status);
              const id = yield* idOf(reservation);
              const put = (key: string, extra: Readonly<Record<string, string>> = {}) =>
                edge.request({
                  actor: person,
                  body: bytes,
                  headers: { 'x-api-key': key, ...extra },
                  method: 'PUT',
                  path: `/core/media/assets/${id}/bytes`,
                });
              const confirm = (key: string) =>
                edge.request({
                  actor: person,
                  body: JSON.stringify({ mediaAssetRef: refOf(world.tenantId, id) }),
                  headers: {
                    'content-type': 'application/json',
                    'idempotency-key': `explicit-${key}`,
                    'x-api-key': key,
                  },
                  method: 'POST',
                  path: '/core/actions/confirm-asset',
                });
              observeOutcome(ctx, 'invalid key PUT', 401, (yield* put('invalid-d20-key')).status);
              observeOutcome(ctx, 'invalid key confirm', 401, (yield* confirm('invalid-d20-key')).status);
              // An allowed caller whose body is refused leaves its confirm attempt open for a retry, with no audit row.
              const beforeConflict = yield* recordedFor(world, machine.principalId);
              const conflicting = yield* edge.request({
                body: bytesOf('NEVER falsely ready'),
                headers: { 'x-api-key': machine.key },
                method: 'PUT',
                path: `/core/media/assets/${id}/bytes`,
              });
              observeOutcome(ctx, 'different bytes PUT', 409, conflicting.status);
              observeRecorded(
                ctx,
                'refused body record',
                { 'data access read': 2, 'invocation core.media.confirm-asset received': 1 },
                addedSince(beforeConflict, yield* recordedFor(world, machine.principalId)),
              );
              const foreign = yield* needed(world.foreign.get('owner'), 'foreign owner');
              const foreignKey = yield* bindKey(world, 'foreign', foreign.tenantId);
              observeOutcome(ctx, 'another tenant key PUT', 404, (yield* put(foreignKey.key)).status);
              observeOutcome(
                ctx,
                'unknown company PUT',
                403,
                (yield* put(machine.key, { 'x-legal-entity-id': '00000000-0000-4000-8000-000000000001' })).status,
              );
              yield* world.admin.unsafe(
                `update core.principal_auth_bindings set status = 'revoked', revoked_at = now() where provider_subject_id = $1`,
                [machine.keyId],
              );
              const revoked = yield* put(machine.key);
              observeOutcome(ctx, 'revoked binding with valid session', 401, revoked.status);
              observeOutcome(
                ctx,
                'status after a revoked binding PUT',
                'uploaded',
                (yield* rowOf(world, id))?.processing_status ?? 'absent',
              );
              observeOutcome(ctx, 'revoked binding confirm', 401, (yield* confirm(machine.key)).status);
              yield* world.admin.unsafe(
                `update core.principal_auth_bindings set status = 'active', revoked_at = null where provider_subject_id = $1`,
                [machine.keyId],
              );
              yield* enrol(world, changeCoreMediaIngestEnrollment, machine, 'revoke');
              const beforeRevoked = yield* recordedFor(world, machine.principalId);
              observeOutcome(ctx, 'revoked workload cannot seal', 403, (yield* put(machine.key)).status);
              observeRecorded(
                ctx,
                'revoked workload record',
                {
                  'audit action.rejected denied': 1,
                  'data access read': 1,
                  'invocation core.media.confirm-asset rejected': 1,
                },
                addedSince(beforeRevoked, yield* recordedFor(world, machine.principalId)),
              );
              // The permission is decided before any byte reaches storage (#1436 BR-05), not only before sealing.
              const written = yield* storedStateOf(world, id);
              observeOutcome(ctx, 'revoked workload writes no object', 'ObjectStorageObjectMissing', written);
              observeOutcome(ctx, 'revoked workload confirm', 403, (yield* confirm(machine.key)).status);
              observeOutcome(
                ctx,
                'status after a revoked workload',
                'uploaded',
                (yield* rowOf(world, id))?.processing_status ?? 'absent',
              );

              const other = yield* bindKey(world, 'unbound');
              yield* enrol(world, changeCoreMediaIngestEnrollment, other, 'revoke');
              const denied = yield* reserveRequest(other.key);
              observeOutcome(ctx, 'revoked workload cannot reserve', 403, denied.status);
            }),
          ),
        ),
    );
  },
);

type MachineKey = Effect.Success<ReturnType<typeof bindKey>>;

/** What makes an enrolled machine ineligible, and what puts it back. Each is a state no operator command writes. */
const INELIGIBLE = [
  {
    apply: (world: MediaE2eWorld, machine: MachineKey) =>
      world.admin.unsafe(
        `insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
         values (gen_random_uuid(), $1::uuid, $2::uuid, 'commerce.storefront-client', gen_random_uuid(), 'active')`,
        [machine.tenantId, machine.principalId],
      ),
    lift: (world: MediaE2eWorld, machine: MachineKey) =>
      world.admin.unsafe(
        `delete from core.access_workload_bindings where principal_id = $1::uuid and workload_key = 'commerce.storefront-client'`,
        [machine.principalId],
      ),
    name: 'a Storefront Client key',
    problem: 'module-target-forbidden',
    status: 403,
  },
  {
    apply: (world: MediaE2eWorld, machine: MachineKey) =>
      world.admin.unsafe(`update core.principals set status = 'disabled' where principal_id = $1::uuid`, [
        machine.principalId,
      ]),
    lift: (world: MediaE2eWorld, machine: MachineKey) =>
      world.admin.unsafe(`update core.principals set status = 'active' where principal_id = $1::uuid`, [
        machine.principalId,
      ]),
    name: 'a disabled principal',
    problem: 'module-target-forbidden',
    status: 403,
  },
  {
    apply: (world: MediaE2eWorld, machine: MachineKey) =>
      world.admin.unsafe(`update core.tenants set status = 'suspended' where tenant_id = $1::uuid`, [machine.tenantId]),
    lift: (world: MediaE2eWorld, machine: MachineKey) =>
      world.admin.unsafe(`update core.tenants set status = 'active' where tenant_id = $1::uuid`, [machine.tenantId]),
    name: 'a suspended tenant',
    problem: 'module-target-forbidden',
    status: 403,
  },
  {
    // The provider deletes a key it finds expired, so the row is written again before every request.
    apply: (world: MediaE2eWorld, machine: MachineKey) => writeKey(world, machine, `now() - interval '1 minute'`),
    lift: (world: MediaE2eWorld, machine: MachineKey) => writeKey(world, machine, `now() + interval '1 hour'`),
    name: 'an expired key',
    problem: 'api-key-authentication-required',
    status: 401,
  },
] as const;

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media machine ingress eligibility',
  (suite) => {
    for (const state of INELIGIBLE) {
      suite.effect(`${state.name} is refused at reserve, PUT, confirm and metadata`, (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* ineligibleMachine() {
              const edge = yield* world.shell;
              const machine = yield* bindKey(world, 'eligible');
              yield* enrol(world, changeCoreMediaOwnUploadMetadataEnrollment, machine);
              const requests = machineRequests(edge, machine);
              const bytes = bytesOf('only an eligible machine');
              // Three assets of the machine's own: sealed, reserved without bytes, and stored but unconfirmed.
              const ready = yield* idOf(yield* requests.reserve(bytes, 'ready'));
              observeOutcome(ctx, 'eligible seal', 200, (yield* requests.put(ready, bytes)).status);
              const reserved = yield* idOf(yield* requests.reserve(bytes, 'reserved'));
              const stranded = yield* idOf(yield* requests.reserve(bytes, 'stranded'));
              yield* strandUploaded(world, requests.put(stranded, bytes), stranded, ctx);

              // The same four requests, sent while ineligible and again afterwards.
              const attempts = [
                ['reserve', requests.reserve(bytes, 'eligibility')],
                ['PUT', requests.put(reserved, bytes)],
                ['confirm', requests.confirm(stranded, 'eligibility')],
                ['metadata', requests.metadata(ready)],
              ] as const;
              const assets = (yield* rowsOf(world)).length;
              const recorded = yield* recordedFor(world, machine.principalId);
              for (const [route, attempt] of attempts) {
                yield* state.apply(world, machine);
                const refused = yield* attempt;
                observeOutcome(ctx, `${state.name}, ${route}`, state.status, refused.status);
                observeOutcome(
                  ctx,
                  `${state.name}, ${route} problem type`,
                  true,
                  textOf(refused.bytes).includes(state.problem),
                );
                yield* state.lift(world, machine);
              }
              observeOutcome(ctx, `${state.name}, assets added`, 0, (yield* rowsOf(world)).length - assets);
              observeOutcome(
                ctx,
                `${state.name}, unconfirmed status`,
                'uploaded',
                (yield* rowOf(world, stranded))?.processing_status ?? 'absent',
              );
              observeOutcome(
                ctx,
                `${state.name}, no byte written`,
                'ObjectStorageObjectMissing',
                yield* storedStateOf(world, reserved),
              );
              observeRecorded(
                ctx,
                `${state.name}, refusals record`,
                {},
                addedSince(recorded, yield* recordedFor(world, machine.principalId)),
              );

              // Control: nothing but the state above refused them.
              for (const [route, attempt] of attempts) {
                observeOutcome(ctx, `${state.name} lifted, ${route}`, 200, (yield* attempt).status);
              }
              observeOutcome(ctx, `${state.name} lifted, assets added`, 1, (yield* rowsOf(world)).length - assets);
              for (const id of [reserved, stranded]) {
                yield* observeReadyMetadata(ctx, `${state.name} lifted, sealed`, bytes, yield* requests.metadata(id));
              }
            }),
          ),
        ),
      );
    }
  },
);

// A deployment key cannot enter an end-user integration route, even with an ingest binding.
it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media ingress credential separation',
  (suite) => {
    suite.effect('deployment, person and unattested system keys cannot borrow the ingest workload', (ctx) =>
      withMediaE2eWorld(
        ctx,
        platformWithBindings(
          JSON.stringify([
            {
              compositionRevision: 'a'.repeat(64),
              providerKeyId: 'machine-deployment',
              sourceAppId: 'catalog',
              sourceBuildMarker: 'fixture-catalog',
            },
          ]),
        ),
        (world) =>
          Effect.scoped(
            Effect.gen(function* refusedKeyKinds() {
              const edge = yield* world.shell;
              const person = yield* needed(world.people.get('uploader'), 'uploader');
              yield* world.grant(person, [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm]);
              for (const kind of ['deployment', 'human', 'system'] as const) {
                // The person has valid Core rights and a matching user origin: another denial must not mask this edge.
                const machine = yield* bindKey(
                  world,
                  kind,
                  world.tenantId,
                  'integration',
                  kind === 'human' ? person.principalId : undefined,
                );
                if (kind === 'system') {
                  yield* world.admin.unsafe(
                    'update core.principals set kind = $1, system_workload_key = $2 where principal_id = $3::uuid',
                    [kind, 'core.media.fixture-other-job', machine.principalId],
                  );
                }
                const result = yield* edge.request({
                  body: JSON.stringify({
                    ...reservationPayload(bytesOf('never stored')),
                    ingestionSource: kind === 'human' ? 'user' : 'system',
                  }),
                  headers: {
                    'content-type': 'application/json',
                    'idempotency-key': `kind-${kind}`,
                    'x-api-key': machine.key,
                  },
                  method: 'POST',
                  path: '/core/actions/upload-asset',
                });
                observeOutcome(ctx, `${kind} credential refused`, 403, result.status);
              }
              observeOutcome(ctx, 'assets after refused credential kinds', 0, (yield* rowsOf(world)).length);
            }),
          ),
      ),
    );
  },
);

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media machine own-upload metadata permission',
  (suite) => {
    suite.effect('metadata has a separate grant, stays with the uploading principal and is freshly revoked', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* ownMetadata() {
            const edge = yield* world.shell;
            const first = yield* bindKey(world, 'metadata-first');
            const second = yield* bindKey(world, 'metadata-second', world.tenantId, 'service');
            const bytes = bytesOf('own metadata content');
            const reserveFor = (key: string, attempt = 'reserve') =>
              edge.request({
                body: JSON.stringify({ ...reservationPayload(bytes), ingestionSource: 'integration' }),
                headers: {
                  'content-type': 'application/json',
                  'idempotency-key': `metadata-${attempt}${key}`,
                  'x-api-key': key,
                },
                method: 'POST',
                path: '/core/actions/upload-asset',
              });
            const firstReservation = yield* reserveFor(first.key);
            observeOutcome(ctx, 'first machine reserve', 200, firstReservation.status);
            const firstId = yield* idOf(firstReservation);
            const secondReservation = yield* reserveFor(second.key);
            observeOutcome(ctx, 'second machine reserve', 200, secondReservation.status);
            const secondId = yield* idOf(secondReservation);
            const metadata = (key: string, id: string, tenantId = world.tenantId) =>
              edge.request({
                body: JSON.stringify({ mediaAssetRef: refOf(tenantId, id) }),
                headers: { 'content-type': 'application/json', 'x-api-key': key },
                method: 'POST',
                path: '/core/reads/asset-metadata',
              });
            observeOutcome(
              ctx,
              'upload permission does not grant metadata',
              403,
              (yield* metadata(first.key, firstId)).status,
            );
            for (const machine of [first, second]) {
              yield* enrol(world, changeCoreMediaOwnUploadMetadataEnrollment, machine);
            }
            const own = yield* metadata(first.key, firstId);
            yield* observePendingMetadata(ctx, 'own pending metadata', bytes, own, world, firstId);
            observeOutcome(
              ctx,
              'own metadata names a storage identity',
              false,
              /storageKey|storageProvider|storageObjectVersionRef/u.test(textOf(own.bytes)),
            );
            observeOutcome(
              ctx,
              'another machine cannot read upload metadata',
              404,
              (yield* metadata(second.key, firstId)).status,
            );
            observeOutcome(
              ctx,
              'metadata of another machine upload',
              404,
              (yield* metadata(first.key, secondId)).status,
            );
            // Legacy rows without an uploader cannot become machine-owned through a metadata grant.
            yield* world.admin.unsafe(
              'update core.media_assets set ingested_by_principal_id = null where media_asset_id = $1::uuid',
              [secondId],
            );
            observeOutcome(
              ctx,
              'metadata of an upload without an uploader',
              404,
              (yield* metadata(second.key, secondId)).status,
            );
            yield* world.admin.unsafe(
              'update core.media_assets set ingested_by_principal_id = $1::uuid where media_asset_id = $2::uuid',
              [second.principalId, secondId],
            );
            const foreign = yield* needed(world.foreign.get('owner'), 'foreign owner');
            observeOutcome(
              ctx,
              'metadata in another tenant',
              404,
              (yield* metadata(first.key, firstId, foreign.tenantId)).status,
            );
            const person = yield* needed(world.people.get('metadataOnly'), 'metadata reader');
            yield* world.grant(person, [MEDIA_CAPABILITIES.metadata]);
            const sessionRead = yield* edge.request({
              actor: person,
              body: JSON.stringify({ mediaAssetRef: refOf(world.tenantId, firstId) }),
              headers: { 'content-type': 'application/json' },
              method: 'POST',
              path: '/core/reads/asset-metadata',
            });
            observeOutcome(ctx, 'person session metadata', 200, sessionRead.status);
            const invalidKey = yield* edge.request({
              actor: person,
              body: JSON.stringify({ mediaAssetRef: refOf(world.tenantId, firstId) }),
              headers: { 'content-type': 'application/json', 'x-api-key': 'invalid-key' },
              method: 'POST',
              path: '/core/reads/asset-metadata',
            });
            observeOutcome(ctx, 'invalid key metadata with valid session', 401, invalidKey.status);
            const personKey = yield* bindKey(
              world,
              'metadata-person',
              world.tenantId,
              'integration',
              person.principalId,
            );
            observeOutcome(ctx, 'person key metadata', 403, (yield* metadata(personKey.key, firstId)).status);

            yield* enrol(world, changeCoreMediaIngestEnrollment, second, 'revoke');
            observeOutcome(
              ctx,
              'metadata permission does not grant upload',
              403,
              (yield* reserveFor(second.key, 'revoked')).status,
            );
            yield* observePendingMetadata(
              ctx,
              'own metadata after the upload permission ended',
              bytes,
              yield* metadata(second.key, secondId),
              world,
              secondId,
            );
            const put = yield* edge.request({
              body: bytes,
              headers: { 'x-api-key': first.key },
              method: 'PUT',
              path: `/core/media/assets/${firstId}/bytes`,
            });
            observeOutcome(ctx, 'seal by the metadata machine', 200, put.status);
            yield* observeReadyMetadata(ctx, 'own sealed metadata', bytes, yield* metadata(first.key, firstId));
            yield* enrol(world, changeCoreMediaOwnUploadMetadataEnrollment, first, 'revoke');
            observeOutcome(ctx, 'revoked metadata permission', 403, (yield* metadata(first.key, firstId)).status);
            const revokedWithSession = yield* edge.request({
              actor: person,
              body: JSON.stringify({ mediaAssetRef: refOf(world.tenantId, firstId) }),
              headers: { 'content-type': 'application/json', 'x-api-key': first.key },
              method: 'POST',
              path: '/core/reads/asset-metadata',
            });
            observeOutcome(ctx, 'revoked metadata permission with valid session', 403, revokedWithSession.status);
            yield* world.admin.unsafe(
              `update core.principal_auth_bindings set status = 'revoked', revoked_at = now() where provider_subject_id = $1`,
              [second.keyId],
            );
            observeOutcome(
              ctx,
              'metadata after a revoked binding',
              401,
              (yield* metadata(second.key, secondId)).status,
            );
          }),
        ),
      ),
    );
  },
);
