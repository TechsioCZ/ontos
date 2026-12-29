import { sha256 } from '@noble/hashes/sha2.js';
import { assetCurrentRead, renameDisplayFilenameAction, uploadAssetAction } from '@app/core-runtime';
import { PLATFORM_TENANT, modulePrincipalDisplayName } from '@app/core-runtime/auth/module-credentials';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Cause, Effect, Exit, Option, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import {
  ModuleCredentialAttestationJson,
  ModuleCredentialAttestationSchema,
} from '../../api/auth/module-credential-attestation.ts';
import { principalOf, skipScenario } from './core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld, ShellEdge } from './core-media-e2e-fixture.ts';

/*
 * The steps every Core Media end-to-end scenario is made of. A step is one real request: a governed Action run, or an
 * HTTP request to the production Shell on loopback. Nothing here decides an outcome; the answers are the system's.
 */

const CORE_MEDIA_MODULE = 'core.media';
const JSON_MEDIA_TYPE = 'application/json';
const CORE_MEDIA_RESOURCE_TYPE = 'core.media.asset';

export const digestOf = (bytes: Uint8Array): string => Hex.encode(sha256(bytes));
export const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);
export const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** A deterministic body of the given length, so a transfer spans many chunks without a random source. */
export const patternBytes = (length: number): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + 7) % 251;
  }
  return bytes;
};

export interface ReservationOptions {
  /** A size other than the bytes' own, for a reservation whose bytes are never sent. */
  readonly declaredByteSize?: number;
  readonly displayFilename?: string;
  readonly idempotencyKey: string;
  readonly mimeType?: string;
  readonly originalFilename?: string;
}

const JsonText = Schema.fromJsonString(Schema.Json);
export const parseJson = (bytes: Uint8Array): typeof Schema.Json.Type =>
  Schema.decodeUnknownSync(JsonText)(textOf(bytes));

/** The answer with its body parsed, when it says the body is JSON. */
const withJson = <Response extends { readonly bytes: Uint8Array; readonly headers: Headers }>(response: Response) => ({
  ...response,
  json: response.headers.get('content-type')?.includes('json') === true ? parseJson(response.bytes) : null,
});

/** The reservation Action, run as the actor through the governed runtime over the real gate. */
export const reservationPayload = (bytes: Uint8Array, options: Omit<ReservationOptions, 'idempotencyKey'> = {}) => {
  const payload = {
    declaredByteSize: options.declaredByteSize ?? bytes.byteLength,
    declaredContentSha256: digestOf(bytes),
    displayFilename: options.displayFilename ?? 'Brochure.pdf',
    ingestionSource: 'user' as const,
    mimeType: options.mimeType ?? 'application/pdf',
  };
  return options.originalFilename === undefined ? payload : { ...payload, originalFilename: options.originalFilename };
};

export const reserve = Effect.fn('CoreMediaE2e.reserve')(function* reserve(
  world: MediaE2eWorld,
  actor: E2eActor,
  bytes: Uint8Array,
  options: ReservationOptions,
) {
  const principal = yield* principalOf(actor);
  return yield* world.withStorage(
    world.actions.runAction({
      payload: reservationPayload(bytes, options),
      principal,
      registration: uploadAssetAction,
      transport: { correlationId: `e2e-reserve-${options.idempotencyKey}`, idempotencyKey: options.idempotencyKey },
    }),
  );
});

export const putBytes = (edge: ShellEdge, actor: E2eActor, mediaAssetId: string, bytes: Uint8Array<ArrayBuffer>) =>
  edge.request({
    actor,
    body: bytes,
    headers: { 'content-type': 'application/octet-stream', 'x-correlation-id': `e2e-put-${mediaAssetId}` },
    method: 'PUT',
    path: `/core/media/assets/${mediaAssetId}/bytes`,
  });

export const downloadOf = (edge: ShellEdge, actor: E2eActor, mediaAssetId: string) =>
  edge.request({
    actor,
    headers: { 'x-correlation-id': `e2e-get-${mediaAssetId}` },
    method: 'GET',
    path: `/core/media/assets/${mediaAssetId}/content`,
  });

export const metadataOf = (edge: ShellEdge, actor: E2eActor, mediaAssetId: string, tenantId = actor.tenantId) =>
  edge
    .request({
      actor,
      body: JSON.stringify({
        mediaAssetRef: {
          moduleId: CORE_MEDIA_MODULE,
          resourceId: mediaAssetId,
          resourceType: CORE_MEDIA_RESOURCE_TYPE,
          tenantId,
        },
      }),
      headers: { 'content-type': JSON_MEDIA_TYPE, 'x-correlation-id': `e2e-meta-${mediaAssetId}` },
      method: 'POST',
      path: '/core/reads/asset-metadata',
    })
    .pipe(Effect.map(withJson));

export interface AssetRow {
  readonly byte_size: string | null;
  readonly content_sha256: string | null;
  readonly media_asset_id: string;
  readonly processing_status: string;
  readonly sealed_at: Date | null;
  readonly storage_key: string;
  readonly storage_object_version_ref: string | null;
}

/** The recorded row, read by the harness's own privileged connection: an observation, never a request. */
export const rowsOf = (world: MediaE2eWorld) =>
  world.admin
    .unsafe<AssetRow>(
      `select media_asset_id, processing_status, byte_size::text as byte_size, content_sha256, sealed_at, storage_key,
              storage_object_version_ref
         from core.media_assets where tenant_id = $1 order by created_at, media_asset_id`,
      [world.tenantId],
    )
    .pipe(Effect.orDie);

export const rowOf = (world: MediaE2eWorld, mediaAssetId: string) =>
  rowsOf(world).pipe(Effect.map((rows) => rows.find((row) => row.media_asset_id === mediaAssetId)));

/** Controlled fixture change for a legacy row or a copy whose original pin differs from the emulator's. */
export const simulateRecordedPin = (world: MediaE2eWorld, id: string, pin: string | null) =>
  world.admin
    .unsafe(
      `update core.media_assets set storage_object_version_ref = $3
       where tenant_id = $1 and media_asset_id = $2 returning media_asset_id`,
      [world.tenantId, id, pin],
    )
    .pipe(Effect.orDie);

/** The fault relays, or the scenario is skipped: without them the run cannot say what a fault does. */
export const requireFaultInjection = (ctx: { readonly skip: (note?: string) => void }, world: MediaE2eWorld) =>
  Option.match(world.faultInjection, {
    onNone: () =>
      skipScenario(ctx, 'BLOCKED: the run names no fault relays (D20_E2E_S3_UPSTREAM, D20_E2E_ENGINE_UPSTREAM)'),
    onSome: Effect.succeed,
  });

const ObservedFailure = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
});
const observedFailure = (failure: Option.Option<unknown>) =>
  failure.pipe(Option.flatMap((value) => Schema.decodeUnknownOption(ObservedFailure)(value)));

/** The tag of the typed failure an effect ended with, `none` when it succeeded, `defect` for anything untyped. */
export const failureTagOf = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) =>
      Exit.isSuccess(exit)
        ? 'none'
        : Option.getOrElse(
            Option.flatMap(observedFailure(Cause.findErrorOption(exit.cause)), ({ _tag }) =>
              Option.fromNullishOr(_tag),
            ),
            () => 'defect',
          ),
    ),
  );

/** The stable code of the typed failure an effect ended with, `none` when it succeeded. */
export const failureCodeOf = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) =>
      Exit.isSuccess(exit)
        ? 'none'
        : Option.getOrElse(
            Option.flatMap(observedFailure(Cause.findErrorOption(exit.cause)), ({ code }) =>
              Option.fromNullishOr(code),
            ),
            () => 'defect',
          ),
    ),
  );

/** The rename Action, run as the actor through the governed runtime over the real gate. */
export const renameAs = (
  world: MediaE2eWorld,
  actor: E2eActor,
  mediaAssetRef: { readonly resourceId: string },
  displayFilename: string,
  idempotencyKey: string,
) =>
  Effect.gen(function* renameStep() {
    const principal = yield* principalOf(actor);
    return yield* world.withStorage(
      world.actions.runAction({
        payload: {
          displayFilename,
          mediaAssetRef: {
            moduleId: CORE_MEDIA_MODULE,
            resourceId: mediaAssetRef.resourceId,
            resourceType: CORE_MEDIA_RESOURCE_TYPE,
            tenantId: actor.tenantId,
          },
        },
        principal,
        registration: renameDisplayFilenameAction,
        transport: { correlationId: `e2e-rename-${idempotencyKey}`, idempotencyKey },
      }),
    );
  });

/** A value the scenario needs, or a defect that names what the world lacked. */
export const needed = <Value>(value: Value | undefined, what: string): Effect.Effect<Value> =>
  value === undefined ? Effect.die(`The world has no ${what}`) : Effect.succeed(value);

/** Repeats a request until its answer is the wanted one, pausing in the database so no timer is involved. */
export const untilStatus = Effect.fn('CoreMediaE2e.untilStatus')(function* untilStatus<
  Response extends { readonly status: number },
>(world: MediaE2eWorld, attempt: Effect.Effect<Response>, status: number, attempts = 40) {
  let answer = yield* attempt;
  for (let remaining = attempts; remaining > 0 && answer.status !== status; remaining -= 1) {
    yield* world.admin.unsafe('select pg_sleep(0.5)').pipe(Effect.orDie);
    answer = yield* attempt;
  }
  return answer;
});

export const refOf = (tenantId: string, mediaAssetId: string) =>
  ({
    moduleId: CORE_MEDIA_MODULE,
    resourceId: mediaAssetId,
    resourceType: CORE_MEDIA_RESOURCE_TYPE,
    tenantId,
  }) as const;

/** The Core owner Current V1 read for the exact refs, run as the actor through the governed Read runtime. */
export const currentOf = (world: MediaE2eWorld, actor: E2eActor, refs: readonly ReturnType<typeof refOf>[]) =>
  Effect.gen(function* currentStep() {
    const principal = yield* principalOf(actor);
    const [first, ...rest] = refs;
    return yield* world.withStorage(
      world.reads.runRead({
        input: { mediaAssetRefs: first === undefined ? [] : [first, ...rest] },
        principal,
        registration: assetCurrentRead,
        transport: { correlationId: `e2e-current-${actor.name}` },
      }),
    );
  });

// ---------------------------------------------------------------------------------------------
// The Core Action routes: `POST /core/actions/<action>` with the Shell's Idempotency-Key header
// ---------------------------------------------------------------------------------------------

/** One Core Action request to the production Shell, answered as its status and parsed JSON body. A null key sends none. */
const coreActionOf = (
  edge: ShellEdge,
  actor: E2eActor,
  action: string,
  payload: typeof Schema.Json.Type,
  idempotencyKey: string | null,
) => {
  const base = {
    'content-type': JSON_MEDIA_TYPE,
    'x-correlation-id': `e2e-${action}-${idempotencyKey ?? 'keyless'}`,
  };
  const headers = idempotencyKey === null ? base : { ...base, 'idempotency-key': idempotencyKey };
  return edge
    .request({ actor, body: JSON.stringify(payload), headers, method: 'POST', path: `/core/actions/${action}` })
    .pipe(Effect.map(withJson));
};

/** The reservation over HTTP: the answer carries the media asset reference, whose id the bytes are then sent to. */
export const reserveOverHttp = (
  edge: ShellEdge,
  actor: E2eActor,
  bytes: Uint8Array,
  options: Omit<ReservationOptions, 'idempotencyKey'> & { readonly idempotencyKey: string | null },
) => coreActionOf(edge, actor, 'upload-asset', reservationPayload(bytes, options), options.idempotencyKey);

/** The confirmation over HTTP: the host settles the stored object, the Action decides under the caller's capability. */
export const confirmOverHttp = (
  edge: ShellEdge,
  actor: E2eActor,
  mediaAssetId: string,
  idempotencyKey: string | null,
  /** The tenant the request names in the reference; the caller's own unless a scenario states another. */
  referencedTenantId = actor.tenantId,
) =>
  coreActionOf(
    edge,
    actor,
    'confirm-asset',
    { mediaAssetRef: refOf(referencedTenantId, mediaAssetId) },
    idempotencyKey,
  );

export const renameOverHttp = (
  edge: ShellEdge,
  actor: E2eActor,
  mediaAssetId: string,
  displayFilename: string,
  idempotencyKey: string | null,
) =>
  coreActionOf(
    edge,
    actor,
    'rename-display-filename',
    { displayFilename, mediaAssetRef: refOf(actor.tenantId, mediaAssetId) },
    idempotencyKey,
  );

/** The disposal decision a scenario states; `revision` tells another decision apart from the same one again. */
export const disposalDecision = (
  revision = 1,
  blockers: readonly { readonly blockerRef: string; readonly kind: 'LEGAL_HOLD' | 'RETENTION_OBLIGATION' }[] = [],
) => ({
  blockerAssessment: { assessedByRef: 'assessment-e2e', blockers },
  decisionRef: 'privacy-decision-e2e',
  decisionRevision: revision,
  disposition: 'DELETE' as const,
});

/** The disposal route of one asset. A null key sends none. */
export const disposeOverHttp = (
  edge: ShellEdge,
  actor: E2eActor | undefined,
  mediaAssetId: string,
  idempotencyKey: string | null,
  decision: ReturnType<typeof disposalDecision> = disposalDecision(),
) => {
  const base = {
    'content-type': JSON_MEDIA_TYPE,
    'x-correlation-id': `e2e-dispose-${idempotencyKey ?? 'keyless'}`,
  };
  const headers = idempotencyKey === null ? base : { ...base, 'idempotency-key': idempotencyKey };
  return edge
    .request({
      actor,
      body: JSON.stringify({ decision }),
      headers,
      method: 'POST',
      path: `/core/media/assets/${mediaAssetId}/disposal`,
    })
    .pipe(Effect.map(withJson));
};

/** The release attested by the issuing host and the Core identity to which it binds the key. */
export interface ModuleKeyIdentity {
  readonly bindingStatus?: 'active' | 'disabled' | 'revoked';
  readonly buildMarker?: string;
  readonly compositionRevision?: string;
  readonly kind?: 'human' | 'integration' | 'service' | 'system';
  readonly principalStatus?: 'active' | 'archived' | 'disabled';
}

/** The issuing host stores the key digest and release attestation even when its Core binding is missing. */
export const storeModuleKey = Effect.fn('MediaE2e.storeModuleKey')(function* storeModuleKey(
  world: MediaE2eWorld,
  appId: string,
  keyId: string,
  key: string,
  options: Pick<ModuleKeyIdentity, 'buildMarker' | 'compositionRevision'> = {},
) {
  const userId = `user-${keyId}`;
  const attestation = yield* Schema.decodeUnknownEffect(ModuleCredentialAttestationSchema)({
    appId,
    bootId: crypto.randomUUID(),
    buildMarker: options.buildMarker ?? `${appId}-build`,
    compositionRevision: options.compositionRevision ?? world.compositionRevision,
    hostId: 'core-media-e2e',
    ontosModuleCredential: 'attested_v2',
  });
  const metadata = yield* Schema.encodeEffect(ModuleCredentialAttestationJson)(attestation);
  yield* world.admin.unsafe(
    `insert into auth."user" (id, name, email, email_verified, created_at, updated_at)
     values ($1, $1, $1 || '@example.invalid', true, now(), now())`,
    [userId],
  );
  yield* world.admin.unsafe(
    `insert into auth.apikey (id, config_id, reference_id, key, metadata, enabled, rate_limit_enabled, created_at, updated_at)
     values ($1, 'default', $2, $3, $4, true, false, now(), now())`,
    [keyId, userId, Buffer.from(sha256(bytesOf(key))).toString('base64url'), metadata],
  );
});

/** A provider key plus the enrolment from which the production Shell derives its module binding. */
export const issueModuleKey = Effect.fn('MediaE2e.issueModuleKey')(function* issueModuleKey(
  world: MediaE2eWorld,
  appId: string,
  keyId: string,
  key: string,
  options: ModuleKeyIdentity = {},
) {
  yield* storeModuleKey(world, appId, keyId, key, options);
  const { defaultLocale, name, slug, tenantId } = PLATFORM_TENANT;
  const principalId = crypto.randomUUID();
  yield* world.admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale)
       values ($1::uuid, $2, $3, 'active', $4) on conflict do nothing`,
    [tenantId, slug, name, defaultLocale],
  );
  yield* world.admin.unsafe(
    `insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
       values ($1::uuid, $2::uuid, $3, $4, $5, case when $3 = 'system' then 'fixture.module-key-job' end)`,
    [
      principalId,
      tenantId,
      options.kind ?? 'service',
      modulePrincipalDisplayName(appId),
      options.principalStatus ?? 'active',
    ],
  );
  yield* world.admin.unsafe(
    `insert into core.principal_auth_bindings
         (tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status, revoked_at)
       values ($1::uuid, $2::uuid, $3, 'better_auth', 'api_key', $4, $5, case when $5 = 'revoked' then now() end)`,
    [tenantId, principalId, STAFF_AUTHENTICATION_NAMESPACE_ID, keyId, options.bindingStatus ?? 'active'],
  );
  return { key, keyId, principalId, tenantId };
});
