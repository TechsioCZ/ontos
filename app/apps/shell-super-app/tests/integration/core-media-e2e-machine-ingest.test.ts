import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ConfigProvider, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { observeContent, observeOutcome } from '../../../../scripts/integration/support/core-media-observations.mts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { MediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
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
    (yield* world.enrolSystemWorkload('core.media.ingest', tenantId, { kind: 'service' })).principalId;
  if (existingPrincipalId === undefined) {
    yield* world.admin.unsafe('update core.principals set kind = $1 where principal_id = $2::uuid', [
      kind,
      principalId,
    ]);
  }
  yield* world.admin.unsafe(
    `insert into auth."user" (id, name, email, email_verified, created_at, updated_at)
     values ($1, $1, $1 || '@example.invalid', true, now(), now())`,
    [keyId],
  );
  yield* world.admin.unsafe(
    `insert into auth.apikey (id, config_id, reference_id, key, enabled, rate_limit_enabled, created_at, updated_at)
     values ($1, 'default', $1, $2, true, false, now(), now())`,
    [keyId, Buffer.from(digestOf(bytesOf(key)), 'hex').toString('base64url')],
  );
  yield* world.admin.unsafe(
    `insert into core.principal_auth_bindings
      (tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
     values ($1::uuid, $2::uuid, $3, 'better_auth', 'api_key', $4, 'active')`,
    [tenantId, principalId, STAFF_AUTHENTICATION_NAMESPACE_ID, keyId],
  );
  return { key, keyId, principalId };
});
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
              expect(reserved.status).toBe(200);
              const id = yield* idOf(reserved);
              const put = yield* edge.request({
                body: bytes,
                headers: { 'x-api-key': machine.key },
                method: 'PUT',
                path: `/core/media/assets/${id}/bytes`,
              });
              observeOutcome(ctx, `${source} seal`, 200, put.status);
              expect(put.status).toBe(200);
              expect((yield* rowOf(world, id))?.processing_status).toBe('ready');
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
              expect(confirmed.status).toBe(200);

              const downloaded = yield* downloadOf(edge, reader, id);
              observeContent(ctx, `${source} stored bytes`, bytes, downloaded.bytes);
              expect(downloaded.bytes).toEqual(bytes);
            }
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
                const refused = yield* reserveRequest(key);
                observeOutcome(ctx, 'invalid key with valid session', 401, refused.status);
                expect(refused.status).toBe(401);
              }
              expect(yield* rowsOf(world)).toHaveLength(before.length);
              expect((yield* reserveRequest(machine.key, { 'x-legal-entity-id': 'invalid-company' })).status).toBe(422);
              const reservation = yield* reserveRequest(machine.key);
              expect(reservation.status).toBe(200);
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
              expect((yield* put('invalid-d20-key')).status).toBe(401);
              expect((yield* confirm('invalid-d20-key')).status).toBe(401);
              const foreign = yield* needed(world.foreign.get('owner'), 'foreign owner');
              const foreignKey = yield* bindKey(world, 'foreign', foreign.tenantId);
              expect((yield* put(foreignKey.key)).status).toBe(404);
              expect(
                (yield* put(machine.key, { 'x-legal-entity-id': '00000000-0000-4000-8000-000000000001' })).status,
              ).toBe(403);
              yield* world.admin.unsafe(
                `update core.principal_auth_bindings set status = 'revoked', revoked_at = now() where provider_subject_id = $1`,
                [machine.keyId],
              );
              const revoked = yield* put(machine.key);
              observeOutcome(ctx, 'revoked binding with valid session', 401, revoked.status);
              expect(revoked.status).toBe(401);
              expect((yield* rowOf(world, id))?.processing_status).toBe('uploaded');
              expect((yield* confirm(machine.key)).status).toBe(401);
              yield* world.admin.unsafe(
                `update core.principal_auth_bindings set status = 'active', revoked_at = null where provider_subject_id = $1`,
                [machine.keyId],
              );
              yield* world.admin.unsafe(
                `update core.access_workload_bindings set status = 'revoked', revoked_at = now() where principal_id = $1::uuid`,
                [machine.principalId],
              );
              observeOutcome(ctx, 'revoked workload cannot seal', 403, (yield* put(machine.key)).status);
              expect((yield* confirm(machine.key)).status).toBe(403);
              expect((yield* rowOf(world, id))?.processing_status).toBe('uploaded');

              const other = yield* bindKey(world, 'unbound');
              yield* world.admin.unsafe(
                `update core.access_workload_bindings set status = 'revoked', revoked_at = now() where principal_id = $1::uuid`,
                [other.principalId],
              );
              const denied = yield* reserveRequest(other.key);
              observeOutcome(ctx, 'revoked workload cannot reserve', 403, denied.status);
              expect(denied.status).toBe(403);
            }),
          ),
        ),
    );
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
                  yield* world.admin.unsafe('update core.principals set kind = $1 where principal_id = $2::uuid', [
                    kind,
                    machine.principalId,
                  ]);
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
                expect(result.status).toBe(403);
              }
              expect(yield* rowsOf(world)).toHaveLength(0);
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
            expect(firstReservation.status).toBe(200);
            const firstId = yield* idOf(firstReservation);
            const secondReservation = yield* reserveFor(second.key);
            expect(secondReservation.status).toBe(200);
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
              yield* world.admin.unsafe(
                `insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
             values (gen_random_uuid(), $1::uuid, $2::uuid, 'core.media.own-upload-metadata', gen_random_uuid(), 'active')`,
                [world.tenantId, machine.principalId],
              );
            }
            const own = yield* metadata(first.key, firstId);
            observeOutcome(ctx, 'own pending metadata', 200, own.status);
            expect(textOf(own.bytes)).toContain('uploaded');
            expect(textOf(own.bytes)).not.toMatch(/storageKey|storageProvider|storageObjectVersionRef/u);
            observeOutcome(
              ctx,
              'another machine cannot read upload metadata',
              404,
              (yield* metadata(second.key, firstId)).status,
            );
            expect((yield* metadata(first.key, secondId)).status).toBe(404);
            // Legacy rows without an uploader cannot become machine-owned through a metadata grant.
            yield* world.admin.unsafe(
              'update core.media_assets set ingested_by_principal_id = null where media_asset_id = $1::uuid',
              [secondId],
            );
            expect((yield* metadata(second.key, secondId)).status).toBe(404);
            yield* world.admin.unsafe(
              'update core.media_assets set ingested_by_principal_id = $1::uuid where media_asset_id = $2::uuid',
              [second.principalId, secondId],
            );
            const foreign = yield* needed(world.foreign.get('owner'), 'foreign owner');
            expect((yield* metadata(first.key, firstId, foreign.tenantId)).status).toBe(404);
            const person = yield* needed(world.people.get('metadataOnly'), 'metadata reader');
            yield* world.grant(person, [MEDIA_CAPABILITIES.metadata]);
            const sessionRead = yield* edge.request({
              actor: person,
              body: JSON.stringify({ mediaAssetRef: refOf(world.tenantId, firstId) }),
              headers: { 'content-type': 'application/json' },
              method: 'POST',
              path: '/core/reads/asset-metadata',
            });
            expect(sessionRead.status).toBe(200);
            const invalidKey = yield* edge.request({
              actor: person,
              body: JSON.stringify({ mediaAssetRef: refOf(world.tenantId, firstId) }),
              headers: { 'content-type': 'application/json', 'x-api-key': 'invalid-key' },
              method: 'POST',
              path: '/core/reads/asset-metadata',
            });
            expect(invalidKey.status).toBe(401);
            const personKey = yield* bindKey(
              world,
              'metadata-person',
              world.tenantId,
              'integration',
              person.principalId,
            );
            expect((yield* metadata(personKey.key, firstId)).status).toBe(403);

            yield* world.admin.unsafe(
              `update core.access_workload_bindings set status = 'revoked', revoked_at = now() where principal_id = $1::uuid and workload_key = 'core.media.ingest'`,
              [second.principalId],
            );
            observeOutcome(
              ctx,
              'metadata permission does not grant upload',
              403,
              (yield* reserveFor(second.key, 'revoked')).status,
            );
            expect((yield* metadata(second.key, secondId)).status).toBe(200);
            const put = yield* edge.request({
              body: bytes,
              headers: { 'x-api-key': first.key },
              method: 'PUT',
              path: `/core/media/assets/${firstId}/bytes`,
            });
            expect(put.status).toBe(200);
            const ready = yield* metadata(first.key, firstId);
            expect(ready.status).toBe(200);
            expect(textOf(ready.bytes)).toContain('ready');
            yield* world.admin.unsafe(
              `update core.access_workload_bindings set status = 'revoked', revoked_at = now() where principal_id = $1::uuid and workload_key = 'core.media.own-upload-metadata'`,
              [first.principalId],
            );
            observeOutcome(ctx, 'revoked metadata permission', 403, (yield* metadata(first.key, firstId)).status);
            const revokedWithSession = yield* edge.request({
              actor: person,
              body: JSON.stringify({ mediaAssetRef: refOf(world.tenantId, firstId) }),
              headers: { 'content-type': 'application/json', 'x-api-key': first.key },
              method: 'POST',
              path: '/core/reads/asset-metadata',
            });
            expect(revokedWithSession.status).toBe(403);
            yield* world.admin.unsafe(
              `update core.principal_auth_bindings set status = 'revoked', revoked_at = now() where provider_subject_id = $1`,
              [second.keyId],
            );
            expect((yield* metadata(second.key, secondId)).status).toBe(401);
          }),
        ),
      ),
    );
  },
);
