import { PublicDocumentKeySchema } from '@app/channel-publication-contracts/public-document';
import {
  TenantModuleStateService,
  TenantServingStatus,
  TenantWorkloadBindingStatus,
  tenantStatesAllowingAccess,
} from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import {
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from 'effect';
import type { Connection } from 'effect/sql/SqlConnection';
import type { SqlError } from 'effect/sql/SqlError';

import { ARTIFACT_NAME_PATTERN, entityTagOf } from '../lifecycle/artifacts.ts';
import { logPersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { PersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { ownerReadsWorkload } from '../owners/workload.ts';
import { RestoreHold } from '../refresh/restore-hold.ts';
import {
  refreshSchedulerWorkload,
  revisionBuilderWorkload,
  signalIntakeWorkload,
} from '../refresh/system-workloads.ts';
import { matchesEntityTag, refusalOutcomeOf } from './answer.ts';
import type { PublicOutcome } from './answer.ts';
import { originMarkSql } from './origin-mark.ts';
import { PublicServingConfig, PublicServingMisconfigured } from './public-serving-config.ts';
import { PublicDocumentStreamAborted } from './stream-aborted.ts';

/*
 * The anonymous document path (#1736) as a service a future route calls. Everything a request may learn is decided from
 * the database by the public routines, on every request, from nothing the caller or a cache remembers. The service
 * reaches persistence only through those routines: it names no table, and it works without a Tenant scope. A not found
 * also carries the mark of this database, read from its catalog (`origin-mark.ts`).
 *
 * One response reads its bytes inside one repeatable-read snapshot, so a switch of the published revision while it
 * streams never tears it: the snapshot still holds the announced revision's chunks, and no chunk of another revision
 * can be read in it. Before every further chunk the service asks, outside that snapshot, whether the announced
 * revision may still be answered. A withdrawal, an invalidation newer than the evidence or an expired bound stops the response with a failure of the stream (an aborted transfer), never with a clean
 * end of a shorter file. The bytes are counted while they stream and compared with the stored length at the end; the
 * digest was compared with the bytes when the revision was staged, and it is the strong validator of the response.
 *
 * The routines know nothing of the Tenant's module state, so the service asks Core for it, before the answer and before
 * every further chunk. A document is served only while the state admits reads; an unreadable state serves nothing.
 *
 * A Tenant held for a restore (`restore-hold.ts`) serves no document: the hold is read from the deployment, not from
 * the database a restore may have rolled back, and a document of a held Tenant answers 503 whatever the database says.
 * A refusal the database gives (a withdrawal above all) is answered as before.
 */

/** What the service needs from a request. It never sees a credential, a cookie or any header but `If-None-Match`. */
export interface PublicDocumentRequest {
  /** The part of a sitemap revision, by name; absent for the index or the feed itself. */
  readonly artifactName?: string | undefined;
  readonly ifNoneMatch?: string | undefined;
  readonly method: string;
  readonly publicKey: string;
}

export class PublicDocuments extends Context.Service<
  PublicDocuments,
  { readonly open: (request: PublicDocumentRequest) => Effect.Effect<PublicOutcome> }
>()('@app/channel-publication/serving/public-documents.service/PublicDocuments') {}

/** Tenant, serve, reason, revision, artifact, byte length, chunk count, digest of `find_public_document`. */
const FoundRow = Schema.Tuple([
  Schema.String,
  Schema.Boolean,
  Schema.OptionFromNullOr(Schema.String),
  Schema.OptionFromNullOr(Schema.String),
  Schema.OptionFromNullOr(Schema.String),
  Schema.OptionFromNullOr(Schema.NumberFromString),
  Schema.OptionFromNullOr(Schema.Number),
  Schema.OptionFromNullOr(Schema.String),
]);
const ChunkRow = Schema.Tuple([Schema.Uint8Array]);
const AdmissibleRow = Schema.Struct({ serve: Schema.Boolean });
const MarkRow = Schema.Tuple([Schema.String]);

/** The longest a request waits for its lookup, as long as a request waits for a connection of a pool of its own. */
const LOOKUP_WAIT = Duration.seconds(1);

const isKey = Schema.is(PublicDocumentKeySchema);
const XML_CONTENT_TYPE = 'application/xml; charset=utf-8';
const MODULE_KEY = 'commerce.channel-publication';
const READING_STATES: ReadonlySet<string> = new Set(tenantStatesAllowingAccess('read'));
/**
 * The machine identities a published document is kept current by: the publication integration, which admits every
 * refresh that asks owners, and the system identities that build, schedule and take in signals. Once one of them loses
 * its binding nothing can refresh or invalidate the document, so it stops being served (#1738). The builder's identity
 * holds the owner reads too, so the integration's own binding is asked by its kind.
 */
const PUBLISHING_WORKLOADS = [
  { principalKind: 'integration', workloadKey: ownerReadsWorkload },
  { principalKind: 'system', workloadKey: revisionBuilderWorkload.jobKey },
  { principalKind: 'system', workloadKey: refreshSchedulerWorkload.jobKey },
  { principalKind: 'system', workloadKey: signalIntakeWorkload.jobKey },
] as const;

const queryFound = `SELECT tenant_id::text, serve, reason, revision_id::text, artifact_id::text, byte_length::text, chunk_count,
  encode(sha256, 'hex') FROM channel_publication.find_public_document($1, $2)`;
const queryChunk = `SELECT bytes FROM channel_publication.read_public_document_chunk($1, $2::uuid, $3::uuid, $4)`;
const queryAdmissible = `SELECT serve FROM channel_publication.public_revision_admissible($1, $2::uuid)`;
const queryOriginMark = `SELECT ${originMarkSql("sha256(convert_to($1, 'UTF8'))")}`;

const decodeRows = <Row extends Schema.Decoder<unknown>>(schema: Row, rows: readonly unknown[]) =>
  Schema.decodeUnknownEffect(Schema.Array(schema))(rows);

/** A not found as this database answers it, so that the proof of a withdrawal can tell it from another's. */
const notFoundHere = Effect.fnUntraced(function* notFoundHere(
  connection: Connection,
  publicKey: string,
): Effect.fn.Return<PublicOutcome, SqlError | Schema.SchemaError> {
  const [row] = yield* decodeRows(MarkRow, yield* connection.executeValues(queryOriginMark, [publicKey]));
  return row === undefined ? { _tag: 'NotFound' } : { _tag: 'NotFound', originMark: row[0] };
});

/** A failed read ends a response that began as an aborted transfer; the statement and its cause stay out of it. */
const abortedAfterLogging = (reason: 'DATABASE_UNAVAILABLE') => (failure: PersistenceFailure) =>
  logPersistenceFailure('A public document read failed', failure).pipe(
    Effect.andThen(Effect.fail(new PublicDocumentStreamAborted({ reason }))),
  );

const readChunk = (
  connection: Connection,
  key: string,
  found: { readonly artifactId: string; readonly revisionId: string },
  chunkNumber: number,
) =>
  connection.executeValues(queryChunk, [key, found.revisionId, found.artifactId, chunkNumber]).pipe(
    Effect.flatMap((rows) => decodeRows(ChunkRow, rows)),
    Effect.matchEffect({ onFailure: abortedAfterLogging('DATABASE_UNAVAILABLE'), onSuccess: Effect.succeed }),
    Effect.flatMap((rows) =>
      Option.match(Option.fromUndefinedOr(rows[0]), {
        onNone: () => Effect.fail(new PublicDocumentStreamAborted({ reason: 'CHUNK_MISSING' })),
        onSome: ([bytes]) => Effect.succeed(bytes),
      }),
    ),
  );

/** The service over the runtime role's client; it installs no Tenant scope, because no Tenant is known yet. */
export const PublicDocumentsLive = Layer.effect(
  PublicDocuments,
  Effect.gen(function* makePublicDocuments() {
    const client = yield* PgClient.PgClient;
    const moduleStates = yield* TenantModuleStateService;
    const tenantStatus = yield* TenantServingStatus;
    const workloadBindings = yield* TenantWorkloadBindingStatus;
    const config = yield* PublicServingConfig;
    const { chunkDeadline, databasePoolSize, maxConcurrentResponses, maxStreamsPerPublication } = config;
    const { responseDeadline } = config;
    const restoreHold = yield* RestoreHold;
    if (maxConcurrentResponses < 1 || maxConcurrentResponses >= databasePoolSize || maxStreamsPerPublication < 1) {
      return yield* new PublicServingMisconfigured({
        databasePoolSize,
        maxConcurrentResponses,
        maxStreamsPerPublication,
      });
    }
    /*
     * A lookup holds a connection while Core answers on another one of the same pool: without a bound, as many lookups as
     * the pool has connections would wait for each other for ever.
     */
    const lookups = Semaphore.makeUnsafe(maxConcurrentResponses);
    const inLookupPlace = <Failure, Requirements>(lookup: Effect.Effect<PublicOutcome, Failure, Requirements>) =>
      Semaphore.takeScoped(lookups, 1).pipe(
        Effect.timeoutOption(LOOKUP_WAIT),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed<PublicOutcome>({ _tag: 'Unavailable' }),
            onSome: () => lookup,
          }),
        ),
        Effect.scoped,
      );
    // The places of the responses that stream, in all and by publication. Each one is a number of this process.
    let streaming = 0;
    const streamsByKey = new Map<string, number>();
    const releaseStream = (publicKey: string) => () => {
      streaming -= 1;
      const held = (streamsByKey.get(publicKey) ?? 0) - 1;
      if (held > 0) {
        streamsByKey.set(publicKey, held);
      } else {
        streamsByKey.delete(publicKey);
      }
    };
    /** A place that the scope gives back, or none at once: a stream is never queued. */
    const takeStream = (scope: Scope.Closeable, publicKey: string) =>
      Effect.uninterruptible(
        Effect.suspend(() => {
          const held = streamsByKey.get(publicKey) ?? 0;
          if (streaming >= maxConcurrentResponses || held >= maxStreamsPerPublication) {
            return Effect.succeed(false);
          }
          streaming += 1;
          streamsByKey.set(publicKey, held + 1);
          return Scope.addFinalizer(scope, Effect.sync(releaseStream(publicKey))).pipe(Effect.as(true));
        }),
      );

    /** An anonymous reader passes no credential check, so the Tenant's own status is asked with its module's. */
    const tenantAdmitsReads = (tenantId: string) =>
      Effect.all(
        [
          tenantStatus.isServed(tenantId),
          moduleStates.getTenantModuleStates(tenantId, [MODULE_KEY]),
          workloadBindings.allBound(tenantId, PUBLISHING_WORKLOADS),
        ],
        { concurrency: 1 },
      ).pipe(
        Effect.map(
          ([served, [record], bound]) => served && bound && record !== undefined && READING_STATES.has(record.state),
        ),
        Effect.catchTag('TenantModuleStateReadUnavailableError', ({ code }) =>
          Effect.logWarning('The module state of a public document could not be read').pipe(
            Effect.annotateLogs({ code }),
            Effect.as(false),
          ),
        ),
      );

    /** Asked outside the snapshot, so a state that changed after the response began is seen. */
    const stillAdmissible = (key: string, found: { readonly revisionId: string; readonly tenantId: string }) =>
      client.unsafe(queryAdmissible, [key, found.revisionId]).pipe(
        Effect.flatMap((rows) => decodeRows(AdmissibleRow, rows)),
        Effect.matchEffect({ onFailure: abortedAfterLogging('DATABASE_UNAVAILABLE'), onSuccess: Effect.succeed }),
        Effect.flatMap(([row]) => (row?.serve === true ? tenantAdmitsReads(found.tenantId) : Effect.succeed(false))),
        Effect.flatMap((admitted) =>
          admitted ? Effect.void : Effect.fail(new PublicDocumentStreamAborted({ reason: 'NO_LONGER_ADMISSIBLE' })),
        ),
      );

    /**
     * The longest a multi-chunk response holds its connection: `responseDeadline` in all, and `chunkDeadline` for each
     * further chunk, so a reader that stalls or trickles loses it long before the whole time. Expiry closes the scope
     * (ROLLBACK, release) and marks the response expired; every further read of the body runs under the same lock and
     * refuses once expired, so a pull never reaches a connection another request may already own and the body fails
     * instead of ending short.
     */
    const armDeadline = Effect.fnUntraced(function* armDeadline(scope: Scope.Closeable) {
      const startedAt = yield* Clock.currentTimeMillis;
      const lease = { expired: false, progressedAt: startedAt };
      const reading = Semaphore.makeUnsafe(1);
      const closeScope = Scope.close(scope, Exit.void);
      const timeLeft = Clock.currentTimeMillis.pipe(
        Effect.map(
          (now) =>
            Math.min(
              startedAt + Duration.toMillis(responseDeadline),
              lease.progressedAt + Duration.toMillis(chunkDeadline),
            ) - now,
        ),
      );
      // Judged under the lock: a read that just delivered has already moved the chunk deadline.
      const expireWhenOver = reading.withPermits(1)(
        timeLeft.pipe(
          Effect.flatMap((left) => {
            if (left > 0) {
              return Effect.succeed(left);
            }
            lease.expired = true;
            return closeScope.pipe(Effect.as(0));
          }),
        ),
      );
      // Sleeps to the nearer deadline and looks again, until a look finds it passed.
      const watchdog = yield* expireWhenOver.pipe(
        Effect.tap((left) => Effect.sleep(Duration.millis(left))),
        Effect.repeat({ while: (left) => left > 0 }),
        Effect.forkDetach,
      );
      yield* Scope.addFinalizer(
        scope,
        Effect.suspend(() => (lease.expired ? Effect.void : Fiber.interrupt(watchdog))),
      );
      const progressed = Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          Effect.sync(() => {
            lease.progressedAt = now;
          }),
        ),
      );
      const guarded = <Value>(read: Effect.Effect<Value, typeof PublicDocumentStreamAborted.Type>) =>
        reading.withPermits(1)(
          Effect.suspend(() =>
            lease.expired
              ? Effect.fail(new PublicDocumentStreamAborted({ reason: 'DEADLINE_EXCEEDED' }))
              : read.pipe(Effect.tap(progressed)),
          ),
        );
      return { closeScope, guarded };
    });

    /** The announced document's bytes, the first chunk already read so the status line is never a promise nobody kept. */
    const documentOutcome = Effect.fnUntraced(function* documentOutcome(
      scope: Scope.Closeable,
      connection: Connection,
      request: { readonly ifNoneMatch: string | undefined; readonly key: string },
      found: {
        readonly artifactId: string;
        readonly byteLength: number;
        readonly chunkCount: number;
        readonly revisionId: string;
        readonly sha256: string;
        readonly tenantId: string;
      },
    ): Effect.fn.Return<PublicOutcome, typeof PublicDocumentStreamAborted.Type> {
      const entityTag = entityTagOf(found.revisionId, found.sha256);
      if (request.ifNoneMatch !== undefined && matchesEntityTag(request.ifNoneMatch, entityTag)) {
        yield* Scope.close(scope, Exit.void);
        return { _tag: 'NotModified', entityTag };
      }
      // An empty document is never an answer; a count that disagrees with the length is a broken store.
      if (found.chunkCount < 1 || found.byteLength < 1) {
        return yield* new PublicDocumentStreamAborted({ reason: 'SIZE_DOES_NOT_MATCH' });
      }
      // Only a document that keeps its connection while its reader drains it takes a place among the streams.
      if (found.chunkCount > 1 && !(yield* takeStream(scope, request.key))) {
        yield* Scope.close(scope, Exit.void);
        return { _tag: 'Unavailable' };
      }
      const first = yield* readChunk(connection, request.key, found, 0);
      let received = first.byteLength;
      // The length is judged when the last chunk was read: a mismatch ends the transfer as a failure, not as a file.
      const finish = Effect.suspend(() =>
        received === found.byteLength
          ? Effect.void
          : Effect.fail(new PublicDocumentStreamAborted({ reason: 'SIZE_DOES_NOT_MATCH' })),
      );
      const announced = { byteLength: found.byteLength, contentType: XML_CONTENT_TYPE, entityTag } as const;
      if (found.chunkCount === 1) {
        // Every byte is in memory: the connection and the snapshot go back before the reader starts.
        yield* finish;
        yield* Scope.close(scope, Exit.void);
        return { _tag: 'Document', body: Stream.make(first), ...announced };
      }
      const { closeScope, guarded } = yield* armDeadline(scope);
      // One chunk per pull: a response never reads ahead of its reader, and the gate runs before every further chunk.
      const rest = Stream.unfold(1, (chunkNumber) =>
        chunkNumber >= found.chunkCount
          ? Effect.undefined
          : stillAdmissible(request.key, found).pipe(
              Effect.andThen(guarded(readChunk(connection, request.key, found, chunkNumber))),
              Effect.map((bytes) => {
                received += bytes.byteLength;
                return [bytes, chunkNumber + 1] as const;
              }),
            ),
      );
      const body = Stream.make(first).pipe(
        Stream.concat(rest),
        Stream.concat(Stream.fromEffect(finish).pipe(Stream.drain)),
        Stream.ensuring(closeScope),
      );
      return { _tag: 'Document', body, ...announced };
    });

    /** The snapshot of one request: reserved connection, the decision and, if it serves, the document. */
    const resolveDocument = Effect.fnUntraced(function* resolveDocument(
      scope: Scope.Closeable,
      request: PublicDocumentRequest,
    ) {
      // `inLookupPlace` bounds the lookups. An answer that carries no stream holds its connection only
      // for the lookup, so no reader, however slow, keeps another request from being told 304, 404 or 503.
      const connection = yield* client.reserve.pipe(Scope.provide(scope));
      yield* Scope.addFinalizer(scope, connection.executeRaw('ROLLBACK', []).pipe(Effect.ignore));
      yield* connection.executeRaw('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', []);
      const rows = yield* connection
        .executeValues(queryFound, [request.publicKey, request.artifactName ?? null])
        .pipe(Effect.flatMap((found) => decodeRows(FoundRow, found)));
      const [row] = rows;
      if (row === undefined) {
        return yield* notFoundHere(connection, request.publicKey);
      }
      const [tenantId, serve, reasonOption, revisionId, artifactId, byteLength, chunkCount, sha256] = row;
      // A held Tenant is answered 503 where a document would be served. What the database refuses stays refused: a
      // withdrawal is never undone by the hold.
      if (serve && (yield* restoreHold.holds(tenantId))) {
        return { _tag: 'Unavailable' } satisfies PublicOutcome;
      }
      if (!serve) {
        const refused = reasonOption.pipe(
          Option.getOrElse(() => ''),
          refusalOutcomeOf,
        );
        return Predicate.isTagged(refused, 'NotFound') ? yield* notFoundHere(connection, request.publicKey) : refused;
      }
      const found = Option.all({ artifactId, byteLength, chunkCount, revisionId, sha256 });
      if (Option.isNone(found) || !(yield* tenantAdmitsReads(tenantId))) {
        return { _tag: 'Unavailable' } satisfies PublicOutcome;
      }
      return yield* documentOutcome(
        scope,
        connection,
        { ifNoneMatch: request.ifNoneMatch, key: request.publicKey },
        { ...found.value, tenantId },
      );
    });

    const open = Effect.fnUntraced(function* open(request: PublicDocumentRequest): Effect.fn.Return<PublicOutcome> {
      if (request.method !== 'GET') {
        return { _tag: 'MethodNotAllowed' };
      }
      const { artifactName } = request;
      if (!isKey(request.publicKey) || (artifactName !== undefined && !ARTIFACT_NAME_PATTERN.test(artifactName))) {
        return { _tag: 'NotFound' };
      }
      // The scope owns the reserved connection, the open snapshot and a stream's place. It is acquired
      // uninterruptibly and released on every exit but a started multi-chunk document, which carries it into its body:
      // an interruption anywhere before that returns the connection, never only a failure or a success.
      return yield* Effect.acquireUseRelease(
        Scope.make(),
        (scope) =>
          inLookupPlace(resolveDocument(scope, request)).pipe(
            Effect.matchEffect({
              onFailure: (failure) =>
                logPersistenceFailure('A public document request could not reach its database', failure).pipe(
                  Effect.as({ _tag: 'Unavailable' } satisfies PublicOutcome),
                ),
              onSuccess: Effect.succeed,
            }),
          ),
        (scope, exit) =>
          Exit.isSuccess(exit) && Predicate.isTagged(exit.value, 'Document')
            ? Effect.void
            : Scope.close(scope, Exit.void),
      );
    });

    return { open };
  }),
);
