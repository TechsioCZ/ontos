import { NodeCrypto } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { sha256 } from '@noble/hashes/sha2.js';
import { Deferred, Effect, Fiber, Option, Ref, Result, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  DatabaseVerificationError,
  verifyRepresentationStorage,
} from '../../scripts/verify-representation-storage.mts';
import { CoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { findPostgresFailure } from '../../src/database/postgres-failure.ts';
import { RepresentationIdentitySchema } from '../../src/search/representations/contracts.ts';
import type { RepresentationIdentity } from '../../src/search/representations/contracts.ts';
import { RepresentationAttemptLimitSchema } from '../../src/search/representations/lifecycle.ts';
import { processRepresentation } from '../../src/search/representations/processing.ts';
import type {
  RepresentationRestriction,
  RepresentationUseObservation,
} from '../../src/search/representations/source.ts';
import { makeRepresentationStoreLive } from '../../src/search/representations/store-live.ts';
import type { RepresentationProcessingStore } from '../../src/search/representations/store-live.ts';
import { RepresentationStoreError } from '../../src/search/representations/store.ts';
import { extractDeterministicText } from '../../src/search/representations/text-extraction.ts';
import type { GovernedRepresentationByteReader } from '../../src/search/representations/text-extraction.ts';
import type { CoreSearchPersistenceDatabase } from '../../src/search/persistence.ts';
import { injectStatementFaults } from '../support/database-faults.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { makeTestDatabaseFromClient, makeTestPgClient, makeTestPgSession } from '../support/database.ts';
import { purgeFixtureRows } from '../support/fixture-cleanup.ts';

/*
 * The representation lifecycle on real PostgreSQL, through the live store as the runtime role. The source is a
 * permitted fixture: an owner observation supplied by the test and fixture TXT bytes, with no Media row or object.
 * Tenants and legal entities are written by the administrative login and removed afterwards.
 */

const strict = { onExcessProperty: 'error' } as const;
const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const attemptLimit = Schema.decodeUnknownSync(RepresentationAttemptLimitSchema, strict)(3);
const decodeIdentity = Schema.decodeUnknownEffect(RepresentationIdentitySchema, strict);
const fixtureText = 'first fixture line\nsecond fixture line';
const fixtureBytes = new TextEncoder().encode(fixtureText);
const leakedLine = 'second fixture line';
const limits = { maxBytes: 1024, maxCharacters: 1024, maxElapsedMs: 10_000, maxFragments: 16 };
const ownerEvidenceRef = 'fixture-owner-current';
const permissionDenied = Option.some('42501');
const unavailableReason = 'storage_unavailable';
/** The only statement of the live store that writes a representation state. */
const representationCas = 'with locked_source as materialized';
const mustStart = 'The pending representation must start';
const sourceRowsStatement =
  'select fence::text, tenant_id::text, legal_entity_id::text, source_key, snapshot, admission from core.search_representation_sources where tenant_id in ($1, $2) order by source_key';
const representationRowsStatement =
  'select identity_key, source_key, snapshot, status, tenant_id::text from core.search_representations where tenant_id in ($1, $2) order by identity_key';
const installScope = "select set_config('ontos.tenant_id', $1, true), set_config('ontos.legal_entity_id', $2, true)";

interface SourceProbeRow {
  readonly admission: string;
  readonly fence: string;
  readonly legal_entity_id: string | null;
  readonly snapshot: string;
  readonly source_key: string;
  readonly tenant_id: string;
}

interface RepresentationProbeRow {
  readonly identity_key: string;
  readonly snapshot: string;
  readonly source_key: string;
  readonly status: string;
  readonly tenant_id: string;
}

interface Scope {
  readonly legalEntityId?: string;
  readonly tenantId: string;
}

const seedTenant = Effect.fn('RepresentationLifecycleTest.seedTenant')(function* seedTenant(admin: PgClient.PgClient) {
  const tenantId = yield* nextUuid;
  yield* Effect.addFinalizer(() =>
    purgeFixtureRows([
      admin.unsafe('delete from core.search_representations where tenant_id = $1', [tenantId]),
      admin.unsafe('delete from core.search_representation_sources where tenant_id = $1', [tenantId]),
      admin.unsafe('delete from core.legal_entities where tenant_id = $1', [tenantId]),
      admin.unsafe('delete from core.tenants where tenant_id = $1', [tenantId]),
    ]).pipe(Effect.orDie),
  );
  yield* admin.unsafe(
    `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Representation tenant', 'active', 'en')`,
    [tenantId, `representation-${tenantId}`],
  );
  return { tenantId } satisfies Scope;
});

/** A seller of the Tenant; the Tenant's finalizer removes it. */
const seedSeller = Effect.fn('RepresentationLifecycleTest.seedSeller')(function* seedSeller(
  admin: PgClient.PgClient,
  tenantId: string,
) {
  const legalEntityId = yield* nextUuid;
  yield* admin.unsafe(
    `insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status) values ($1, $2, 'Representation seller', 'CZ', $3, 'active')`,
    [legalEntityId, tenantId, legalEntityId],
  );
  return { legalEntityId, tenantId } satisfies Scope;
});

/** The trusted operational scope a governed host would bind the store to. */
const authorityFor = Effect.fn('RepresentationLifecycleTest.authority')(function* authorityFor(scope: Scope) {
  const principalId = yield* nextUuid;
  const principal = {
    authBindingId: principalId,
    authContextRef: `representation-lifecycle-${principalId}`,
    authMethod: 'session',
    principalId,
    tenantId: scope.tenantId,
  } as const;
  const trusted = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)(
    scope.legalEntityId === undefined ? principal : { ...principal, legalEntityId: scope.legalEntityId },
  );
  return { ...trusted, correlationId: `representation-lifecycle-${principalId}` };
});

const identityFor = (scope: Scope, resourceId: string) => {
  const resourceRef = {
    moduleId: 'core.media',
    resourceId,
    resourceType: 'core.media.asset',
    tenantId: scope.tenantId,
  };
  const representationScope = {
    consumerId: 'search',
    fieldScopeRef: 'content',
    purposeRef: 'document-search',
    tenantId: scope.tenantId,
  };
  return decodeIdentity({
    format: 'txt',
    generation: { extractorId: 'core.search.txt', extractorVersion: '1', projectionGeneration: 'lifecycle-v1' },
    kind: 'text_extraction',
    provenance: 'machine_extraction',
    scope:
      scope.legalEntityId === undefined
        ? representationScope
        : { ...representationScope, legalEntityId: scope.legalEntityId },
    source: {
      media: {
        byteSize: fixtureBytes.length,
        contentSha256: Hex.encode(sha256(fixtureBytes)),
        resourceRef,
        revision: 1,
      },
      ownerBasis: [],
      resourceRef,
      sourceRevision: '1',
    },
  });
};

const sourceOf = (identity: RepresentationIdentity) => ({ basis: identity.source, scope: identity.scope });
const eligible = (identity: RepresentationIdentity): RepresentationUseObservation => ({
  kind: 'eligible',
  ownerEvidenceRef,
  scope: identity.scope,
  source: identity.source,
});
const denied: RepresentationUseObservation = { kind: 'denied' };
const restrictionOf = (identity: RepresentationIdentity): RepresentationRestriction => ({
  decisionRef: 'privacy-decision-restrict',
  measure: 'RESTRICT',
  resourceRef: identity.source.resourceRef,
  scope: identity.scope,
});

/** Source created, admitted by a current owner observation, and the representation pending. */
const admit = Effect.fn('RepresentationLifecycleTest.admit')(function* admit(
  store: RepresentationProcessingStore,
  identity: RepresentationIdentity,
) {
  const initial = yield* store.ensureSource(sourceOf(identity));
  const observed = yield* store.observe(sourceOf(identity), initial.fence, eligible(identity));
  expect(observed).toMatchObject({ kind: 'updated', source: { admission: { kind: 'current' }, fence: 1 } });
  yield* store.ensureRepresentation(identity, attemptLimit);
  return observed.source;
});

/** The deterministic TXT extraction of the fixture bytes, as the worker would hand it to publish. */
const extracted = Effect.fn('RepresentationLifecycleTest.extract')(function* extracted(
  identity: RepresentationIdentity,
  fence: number,
) {
  const outcome = yield* extractDeterministicText({
    identity,
    limits,
    observation: eligible(identity),
    reader: {
      read: () =>
        Effect.succeed({
          kind: 'offered',
          offer: { body: Stream.make(fixtureBytes), mediaAssetRef: identity.source.media.resourceRef, revision: 1 },
        } as const),
    },
    source: { admission: { kind: 'current', ownerEvidenceRef }, basis: identity.source, fence, scope: identity.scope },
  });
  expect(outcome.kind).toBe('extracted');
  return outcome;
});

const openWorld = Effect.fn('RepresentationLifecycleTest.openWorld')(function* openWorld() {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeTestPgClient(connections.admin.connectionString);
  const runtime = yield* makeTestPgClient(connections.runtime.connectionString);
  const database: CoreSearchPersistenceDatabase = {
    executor: yield* makeTestDatabaseFromClient(runtime, coreRelations),
  };
  const storeFor = (scope: Scope) =>
    authorityFor(scope).pipe(
      Effect.map((authority) =>
        makeRepresentationStoreLive(database, { authority, enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT }),
      ),
    );
  /** A direct runtime-role statement inside its own transaction, scoped like the operational scope installer. */
  const asRuntime = <Row extends object>(scope: Scope, statement: string, parameters: readonly unknown[] = []) =>
    runtime
      .unsafe(installScope, [scope.tenantId, scope.legalEntityId ?? ''])
      .pipe(Effect.andThen(runtime.unsafe<Row>(statement, parameters)), runtime.withTransaction);
  /** Capture only the statement outcome, then roll back before closing the reserved session. */
  const probeRuntimeWrite = <Row extends object>(
    scope: Scope,
    statement: string,
    parameters: readonly unknown[] = [],
  ) =>
    Effect.gen(function* rollbackProbe() {
      const session = yield* makeTestPgSession(connections.runtime.connectionString);
      return yield* Effect.acquireUseRelease(
        session.unsafe('begin'),
        () =>
          session
            .unsafe(installScope, [scope.tenantId, scope.legalEntityId ?? ''])
            .pipe(Effect.andThen(Effect.result(session.unsafe<Row>(statement, parameters)))),
        () => session.unsafe('rollback').pipe(Effect.orDie),
      );
    }).pipe(Effect.scoped);
  return { admin, asRuntime, probeRuntimeWrite, storeFor };
});

const representationRows = (admin: PgClient.PgClient, tenantId: string) =>
  admin.unsafe<{ attempts: string; snapshot: string; status: string }>(
    `select status, snapshot, snapshot::jsonb ->> 'attempts' as attempts from core.search_representations where tenant_id = $1`,
    [tenantId],
  );

const leakedTextRows = (admin: PgClient.PgClient, tenantId: string) =>
  admin
    .unsafe<{ leaked: string }>(
      'select count(*)::text as leaked from core.search_representations where tenant_id = $1 and position($2::text in snapshot) > 0',
      [tenantId, leakedLine],
    )
    .pipe(Effect.map(([row]) => row?.leaked));

const postgresCode = <A, E>(result: Result.Result<A, E>) =>
  Result.match(result, {
    onFailure: (failure) => Option.map(findPostgresFailure(failure), ({ code }) => code),
    onSuccess: () => Option.none(),
  });

/** Holds the observed fiber at its first representation compare-and-set until the test resumes it. */
const pauseAtCompareAndSet = Effect.fn('RepresentationLifecycleTest.pauseAtCompareAndSet')(function* pause(
  resume: Deferred.Deferred<true>,
) {
  const paused = yield* Deferred.make<true>();
  const armed = yield* Ref.make(true);
  const hook = injectStatementFaults((statement) =>
    statement.includes(representationCas)
      ? Ref.getAndSet(armed, false).pipe(
          Effect.flatMap((first) =>
            first ? Deferred.succeed(paused, true).pipe(Effect.andThen(Deferred.await(resume))) : Effect.void,
          ),
        )
      : Effect.void,
  );
  return { hook, paused };
});

/** Counts every statement the observed effect sends towards PostgreSQL. */
const increment = (count: number) => count + 1;
const countStatements = Effect.gen(function* countStatements() {
  const sent = yield* Ref.make(0);
  return { counted: injectStatementFaults(() => Ref.update(sent, increment)), statements: Ref.get(sent) };
});

/** The worker's begin of a pending representation; any other answer ends the proof. */
const startAttempt = Effect.fn('RepresentationLifecycleTest.startAttempt')(function* startAttempt(
  store: RepresentationProcessingStore,
  identity: RepresentationIdentity,
) {
  const begun = yield* store.begin(identity, eligible(identity));
  if (begun.kind !== 'started') {
    return yield* Effect.die(mustStart);
  }
  return begun.attempt;
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('search representation lifecycle', (suite) => {
  suite.effect('rebuilds only sources still eligible for the new projection generation', () =>
    Effect.gen(function* rebuild() {
      const { admin, storeFor } = yield* openWorld();
      const tenant = yield* seedTenant(admin);
      const store = yield* storeFor(tenant);
      const retained = yield* identityFor(tenant, yield* nextUuid);
      const revoked = yield* identityFor(tenant, yield* nextUuid);
      const reads = yield* Ref.make<readonly string[]>([]);
      const retainedId = retained.source.media.resourceRef.resourceId;
      const revokedId = revoked.source.media.resourceRef.resourceId;
      const reader: GovernedRepresentationByteReader = {
        read: ({ source }) =>
          Ref.update(reads, (ids) => [...ids, source.media.resourceRef.resourceId]).pipe(
            Effect.as({
              kind: 'offered',
              offer: {
                body: Stream.make(fixtureBytes),
                mediaAssetRef: source.media.resourceRef,
                revision: 1,
              },
            } as const),
          ),
      };
      const processSource = (identity: RepresentationIdentity, observation: RepresentationUseObservation) =>
        processRepresentation({
          attemptLimit,
          identity,
          limits,
          observe: () => Effect.succeed(observation),
          reader,
          store,
        });
      for (const identity of [retained, revoked]) {
        expect(yield* processSource(identity, eligible(identity))).toEqual({ kind: 'published' });
        expect((yield* store.read(identity, eligible(identity), identity.generation)).kind).toBe('ready');
      }
      expect(yield* Ref.get(reads)).toEqual([retainedId, revokedId]);
      const generation = { ...retained.generation, projectionGeneration: 'lifecycle-v2' };
      const rebuilt = yield* decodeIdentity({ ...retained, generation });
      const excluded = yield* decodeIdentity({ ...revoked, generation });
      expect(yield* store.read(retained, eligible(retained), rebuilt.generation)).toEqual({
        kind: 'unready',
        reason: 'incompatible_generation',
      });
      expect(yield* store.read(revoked, denied, revoked.generation)).toEqual({
        kind: 'unready',
        reason: 'authority_denied',
      });
      expect(yield* processSource(excluded, denied)).toEqual({ kind: 'unready', reason: 'authority_unready' });
      expect(yield* Ref.get(reads)).toEqual([retainedId, revokedId]);
      expect(yield* Effect.flip(store.read(excluded, denied, excluded.generation))).toMatchObject({
        reason: 'missing_representation',
      });
      expect(yield* store.read(revoked, eligible(revoked), revoked.generation)).toEqual({
        kind: 'unready',
        reason: 'source_invalidated',
      });
      expect(yield* processSource(rebuilt, eligible(rebuilt))).toEqual({ kind: 'published' });
      expect(yield* Ref.get(reads)).toEqual([retainedId, revokedId, retainedId]);
      const read = yield* store.read(rebuilt, eligible(rebuilt), rebuilt.generation);
      expect(read).toMatchObject({ identity: rebuilt, kind: 'ready' });
      expect(read.kind === 'ready' ? read.content.fragments.map(({ text }) => text) : []).toEqual(
        fixtureText.split('\n'),
      );
    }).pipe(Effect.scoped),
  );

  suite.effect('fences concurrent attempts: one begin wins, the loser is already processing', () =>
    Effect.gen(function* attemptFencing() {
      const { admin, storeFor } = yield* openWorld();
      const tenant = yield* seedTenant(admin);
      const store = yield* storeFor(tenant);
      const identity = yield* identityFor(tenant, yield* nextUuid);
      const source = yield* admit(store, identity);
      const resume = yield* Deferred.make<true>();
      const contenders = yield* Effect.all([pauseAtCompareAndSet(resume), pauseAtCompareAndSet(resume)]);
      const fibers = yield* Effect.forEach(
        contenders,
        ({ hook }) => store.begin(identity, eligible(identity)).pipe(hook, Effect.forkChild),
        { concurrency: 1 },
      );
      // Both transactions have read the pending state before either compare-and-set runs.
      yield* Effect.forEach(contenders, ({ paused }) => Deferred.await(paused), { discard: true });
      yield* Deferred.succeed(resume, true);
      const results = yield* Effect.forEach(fibers, Fiber.join, { concurrency: 1 });
      const started = results.flatMap((result) => (result.kind === 'started' ? [result.attempt] : []));
      expect(started).toHaveLength(1);
      expect(results.filter((result) => result.kind === 'unready')).toEqual([
        { kind: 'unready', reason: 'already_processing' },
      ]);
      const [winner] = started;
      expect(winner).toMatchObject({ attemptNumber: 1, sourceFence: source.fence });
      expect(
        (yield* representationRows(admin, tenant.tenantId)).map(({ attempts, status }) => [status, attempts]),
      ).toEqual([['processing', '1']]);
      expect(yield* store.processingAttempt(identity)).toEqual(winner);
      if (winner === undefined) {
        return;
      }

      const outcome = yield* extracted(identity, source.fence);
      expect(yield* store.abandon(identity, winner)).toBe(true);
      expect(yield* store.begin(identity, eligible(identity))).toMatchObject({
        attempt: { attemptNumber: 2 },
        kind: 'started',
      });
      expect(yield* store.publish(identity, winner, eligible(identity), outcome)).toEqual({
        kind: 'rejected',
        reason: 'stale_attempt',
      });
      expect(yield* store.read(identity, eligible(identity), identity.generation)).toEqual({
        kind: 'unready',
        reason: 'processing',
      });
      expect(yield* leakedTextRows(admin, tenant.tenantId)).toBe('0');
    }).pipe(Effect.scoped),
  );

  suite.effect('replays initialization and publication without a second row or a second text', () =>
    Effect.gen(function* replayIdempotency() {
      const { admin, storeFor } = yield* openWorld();
      const tenant = yield* seedTenant(admin);
      const store = yield* storeFor(tenant);
      const identity = yield* identityFor(tenant, yield* nextUuid);
      const first = yield* store.ensureSource(sourceOf(identity));
      expect(yield* store.ensureSource(sourceOf(identity))).toEqual(first);
      const source = yield* admit(store, identity);
      yield* store.ensureRepresentation(identity, attemptLimit);
      const [counts] = yield* admin.unsafe<{ representations: string; sources: string }>(
        `select (select count(*) from core.search_representation_sources where tenant_id = $1)::text as sources,
           (select count(*) from core.search_representations where tenant_id = $1)::text as representations`,
        [tenant.tenantId],
      );
      expect(counts).toEqual({ representations: '1', sources: '1' });

      const attempt = yield* startAttempt(store, identity);
      const outcome = yield* extracted(identity, source.fence);
      expect(yield* store.publish(identity, attempt, eligible(identity), outcome)).toEqual({ kind: 'published' });
      const published = yield* representationRows(admin, tenant.tenantId);
      // A late replay of the same publication is fenced by its token and changes nothing.
      expect(yield* store.publish(identity, attempt, eligible(identity), outcome)).toEqual({
        kind: 'rejected',
        reason: 'stale_attempt',
      });
      const replayed = yield* representationRows(admin, tenant.tenantId);
      expect(replayed).toEqual(published);
      expect(replayed.map(({ status }) => status)).toEqual(['ready']);
      const read = yield* store.read(identity, eligible(identity), identity.generation);
      expect(read).toMatchObject({ kind: 'ready' });
      expect(read.kind === 'ready' ? read.content.fragments.map(({ text }) => text) : []).toEqual(
        fixtureText.split('\n'),
      );
    }).pipe(Effect.scoped),
  );

  suite.effect('rejects a publication after a restriction during processing and releases no text', () =>
    Effect.gen(function* restrictionDuringProcessing() {
      const { admin, storeFor } = yield* openWorld();
      const tenant = yield* seedTenant(admin);
      const store = yield* storeFor(tenant);
      const identity = yield* identityFor(tenant, yield* nextUuid);
      const source = yield* admit(store, identity);
      const attempt = yield* startAttempt(store, identity);
      const outcome = yield* extracted(identity, source.fence);
      expect(yield* store.restrict(sourceOf(identity), source.fence, restrictionOf(identity))).toMatchObject({
        kind: 'updated',
        source: { admission: { kind: 'restricted' }, fence: source.fence + 1 },
      });
      expect(yield* store.publish(identity, attempt, eligible(identity), outcome)).toEqual({
        kind: 'rejected',
        reason: 'source_restricted',
      });
      const unready = { kind: 'unready', reason: 'source_restricted' };
      expect(yield* store.read(identity, eligible(identity), identity.generation)).toEqual(unready);
      expect(yield* store.begin(identity, eligible(identity))).toEqual(unready);
      expect((yield* representationRows(admin, tenant.tenantId)).map(({ status }) => status)).toEqual(['invalidated']);
      expect(yield* leakedTextRows(admin, tenant.tenantId)).toBe('0');
    }).pipe(Effect.scoped),
  );

  suite.effect('isolates sellers, the tenant-wide scope and tenants as the runtime role', () =>
    Effect.gen(function* runtimeIsolation() {
      const { admin, asRuntime, probeRuntimeWrite, storeFor } = yield* openWorld();
      const tenant = yield* seedTenant(admin);
      const other = yield* seedTenant(admin);
      const sellerA = yield* seedSeller(admin, tenant.tenantId);
      const sellerB = yield* seedSeller(admin, tenant.tenantId);
      const resourceId = yield* nextUuid;
      const scopes: readonly Scope[] = [sellerA, sellerB, tenant, other];
      const parties = yield* Effect.forEach(
        scopes,
        Effect.fnUntraced(function* party(scope) {
          const store = yield* storeFor(scope);
          const identity = yield* identityFor(scope, resourceId);
          yield* admit(store, identity);
          return { identity, scope, store };
        }),
        { concurrency: 1 },
      );
      const sourceRows = yield* admin.unsafe<SourceProbeRow>(sourceRowsStatement, [tenant.tenantId, other.tenantId]);
      const originalRepresentationRows = yield* admin.unsafe<RepresentationProbeRow>(representationRowsStatement, [
        tenant.tenantId,
        other.tenantId,
      ]);
      // The same basis under each scope is a distinct source and a distinct representation identity.
      expect(new Set(sourceRows.map(({ source_key }) => source_key)).size).toBe(scopes.length);
      expect(new Set(originalRepresentationRows.map(({ identity_key }) => identity_key)).size).toBe(scopes.length);
      const rowOf = (scope: Scope) =>
        sourceRows.filter(
          (row) => row.tenant_id === scope.tenantId && row.legal_entity_id === (scope.legalEntityId ?? null),
        );
      expect(scopes.map((scope) => rowOf(scope).length)).toEqual([1, 1, 1, 1]);

      yield* Effect.forEach(
        parties,
        Effect.fnUntraced(function* isolated({ identity, scope, store }) {
          // Control: the counter does observe the statements of an admitted lookup.
          const control = yield* countStatements;
          const own = yield* store.lookupSource(sourceOf(identity)).pipe(control.counted);
          expect(own.pipe(Option.map(({ scope: stored }) => stored))).toEqual(Option.some(identity.scope));
          expect(yield* control.statements).toBeGreaterThan(0);
          const ownSources = rowOf(scope).map(({ source_key }) => source_key);
          const visibleSources = yield* asRuntime<{ source_key: string }>(
            scope,
            'select source_key from core.search_representation_sources order by source_key',
          );
          expect(visibleSources.map(({ source_key }) => source_key)).toEqual(ownSources);
          const visibleRepresentations = yield* asRuntime<{ source_key: string }>(
            scope,
            'select source_key from core.search_representations order by source_key',
          );
          expect(visibleRepresentations.map(({ source_key }) => source_key)).toEqual(ownSources);
          const foreign = parties.filter((candidate) => candidate.scope !== scope);
          yield* Effect.forEach(
            foreign,
            Effect.fnUntraced(function* refused({ identity: foreignIdentity }) {
              const { counted, statements } = yield* countStatements;
              const lookup = yield* Effect.flip(store.lookupSource(sourceOf(foreignIdentity)).pipe(counted));
              expect(lookup).toBeInstanceOf(RepresentationStoreError);
              expect(lookup.reason).toBe(unavailableReason);
              const read = yield* Effect.flip(
                store.read(foreignIdentity, eligible(foreignIdentity), foreignIdentity.generation).pipe(counted),
              );
              expect(read).toBeInstanceOf(RepresentationStoreError);
              expect(read.reason).toBe(unavailableReason);
              expect(yield* statements).toBe(0);
            }),
            { discard: true },
          );
        }),
        { discard: true },
      );

      const [sourceOfB] = rowOf(sellerB).map(({ source_key }) => source_key);
      expect(
        postgresCode(
          yield* probeRuntimeWrite(
            sellerA,
            `insert into core.search_representations (tenant_id, source_key, identity_key, status, snapshot) values ($1, $2, $3, 'pending', '{}')`,
            [tenant.tenantId, sourceOfB, 'f'.repeat(64)],
          ),
        ),
      ).toEqual(permissionDenied);
      expect(
        postgresCode(
          yield* probeRuntimeWrite(
            sellerA,
            `insert into core.search_representation_sources (tenant_id, legal_entity_id, source_key, admission, fence, snapshot) values ($1, $2, $3, 'unavailable', 0, '{}')`,
            [tenant.tenantId, sellerB.legalEntityId, 'e'.repeat(64)],
          ),
        ),
      ).toEqual(permissionDenied);
      yield* Effect.forEach(
        [
          'update core.search_representation_sources set tenant_id = tenant_id',
          'update core.search_representation_sources set legal_entity_id = legal_entity_id',
          'update core.search_representation_sources set source_key = source_key',
          'delete from core.search_representation_sources',
          'update core.search_representations set tenant_id = tenant_id',
          'update core.search_representations set source_key = source_key',
          'update core.search_representations set identity_key = identity_key',
          'delete from core.search_representations',
        ],
        (statement) =>
          probeRuntimeWrite(sellerA, statement).pipe(
            Effect.map((outcome) => expect(postgresCode(outcome)).toEqual(permissionDenied)),
          ),
        { discard: true },
      );
      // A permitted update really changes a row inside the probe, but cannot commit.
      const control = yield* probeRuntimeWrite<{ fence: string }>(
        sellerA,
        'update core.search_representation_sources set fence = fence + 1 returning fence::text',
      );
      expect(control).toEqual(Result.succeed([{ fence: '2' }]));
      expect(yield* admin.unsafe<SourceProbeRow>(sourceRowsStatement, [tenant.tenantId, other.tenantId])).toEqual(
        sourceRows,
      );
      expect(
        yield* admin.unsafe<RepresentationProbeRow>(representationRowsStatement, [tenant.tenantId, other.tenantId]),
      ).toEqual(originalRepresentationRows);
    }).pipe(Effect.scoped),
  );

  suite.effect('does not resurrect a restricted representation from restored rows', () =>
    Effect.gen(function* restoreDoesNotResurrect() {
      const { admin, storeFor } = yield* openWorld();
      const tenant = yield* seedTenant(admin);
      const store = yield* storeFor(tenant);
      const identity = yield* identityFor(tenant, yield* nextUuid);
      const source = yield* admit(store, identity);
      const attempt = yield* startAttempt(store, identity);
      const outcome = yield* extracted(identity, source.fence);
      expect(yield* store.publish(identity, attempt, eligible(identity), outcome)).toEqual({ kind: 'published' });
      const [backupSource] = yield* admin.unsafe<{ admission: string; fence: string; snapshot: string }>(
        'select admission, fence::text, snapshot from core.search_representation_sources where tenant_id = $1',
        [tenant.tenantId],
      );
      const [backupRepresentation] = yield* representationRows(admin, tenant.tenantId);
      expect(backupRepresentation?.status).toBe('ready');

      const restricted = yield* store.restrict(sourceOf(identity), source.fence, restrictionOf(identity));
      expect(restricted.source.admission.kind).toBe('restricted');
      // A restore writes back the copies taken before the restriction.
      yield* admin.unsafe(
        'update core.search_representation_sources set admission = $2, fence = $3::bigint, snapshot = $4 where tenant_id = $1',
        [tenant.tenantId, backupSource?.admission, backupSource?.fence, backupSource?.snapshot],
      );
      yield* admin.unsafe('update core.search_representations set status = $2, snapshot = $3 where tenant_id = $1', [
        tenant.tenantId,
        backupRepresentation?.status,
        backupRepresentation?.snapshot,
      ]);
      expect(yield* representationRows(admin, tenant.tenantId)).toEqual([backupRepresentation]);

      // The owner's fresh observation of the restricted source is what every use is checked against.
      const refused = { kind: 'unready', reason: 'authority_denied' };
      expect(yield* store.read(identity, denied, identity.generation)).toEqual(refused);
      expect(yield* store.begin(identity, denied)).toEqual(refused);
      const reclosed = yield* store.observe(sourceOf(identity), source.fence, denied);
      expect(reclosed).toMatchObject({
        kind: 'updated',
        source: { admission: { kind: 'invalidated' }, fence: source.fence + 1 },
      });
      expect(yield* store.read(identity, eligible(identity), identity.generation)).toEqual({
        kind: 'unready',
        reason: 'source_invalidated',
      });
    }).pipe(Effect.scoped),
  );

  suite.effect('verifies representation storage and rejects state-check drift in rolled-back catalogs', () =>
    Effect.gen(function* verifierDrift() {
      const connections = yield* loadDatabaseConnectionPair();
      const session = yield* makeTestPgSession(connections.admin.connectionString);
      const verify = verifyRepresentationStorage.pipe(
        Effect.provideService(CoreDatabase, { executor: yield* makeTestDatabaseFromClient(session, coreRelations) }),
      );
      const drifted = (statement: string) =>
        session
          .unsafe('begin')
          .pipe(
            Effect.andThen(session.unsafe(statement)),
            Effect.andThen(Effect.flip(verify)),
            Effect.ensuring(session.unsafe('rollback').pipe(Effect.orDie)),
          );
      yield* verify;
      expect(
        yield* drifted(
          "alter table core.search_representations add constraint search_representations_drift_ck check (status <> 'ready')",
        ),
      ).toBeInstanceOf(DatabaseVerificationError);
      yield* verify;
      expect(
        yield* drifted(
          "alter table core.search_representation_sources add constraint search_representation_sources_drift_ck check (admission <> 'current') not valid",
        ),
      ).toBeInstanceOf(DatabaseVerificationError);
      yield* verify;
    }).pipe(Effect.scoped),
  );
});
