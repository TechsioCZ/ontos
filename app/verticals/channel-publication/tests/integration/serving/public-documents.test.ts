import { NodeCrypto } from '@effect/platform-node';
import { Context, DateTime, Deferred, Duration, Effect, Fiber, Layer, Predicate, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';

import type { PublicOutcome } from '../../../src/serving/answer.ts';
import type { PersistenceFailure } from '../../../src/lifecycle/persistence-failure.ts';
import { PublicDocuments } from '../../../src/serving/public-documents.service.ts';
import { PublicDocumentStreamAborted } from '../../../src/serving/stream-aborted.ts';
import { indexListing, makeLifecycleWorld, partText, publishSitemap } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import {
  moduleStatesOf,
  tenantStatusOf,
  outageOf,
  configuredServingLayer,
  servingLayer,
  stallingLookupOf,
  workloadBindingsOf,
} from '../../support/public-documents-harness.fixture.ts';
import { pauseFor, withinSeconds } from '../../support/real-time.fixture.ts';
import { holdText, restoreHoldOf } from '../../support/restore-hold.fixture.ts';
import type { RestoreHoldLayer } from '../../support/restore-hold.fixture.ts';
import { Count } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

const S = '"channel_publication"';
const decoder = new TextDecoder();

/** A part larger than two chunks, so a response really is more than one read. */
const longPart = (target: SeededTarget, marker: string) => partText(target, marker, 600_000);

/** The service of one world, built once in the test's scope. */
const documentsOf = Effect.fnUntraced(function* documentsOf(
  world: LifecycleWorld,
  options: {
    readonly chunkDeadline?: Duration.Duration;
    readonly client?: LifecycleWorld['runtime'];
    readonly maxStreamsPerPublication?: number;
    readonly moduleStates?: ReturnType<typeof moduleStatesOf>;
    readonly responseDeadline?: Duration.Duration;
    readonly restoreHold?: RestoreHoldLayer;
    readonly tenantStatus?: ReturnType<typeof tenantStatusOf>;
    readonly workloadBindings?: ReturnType<typeof workloadBindingsOf>;
  } = {},
) {
  const context = yield* Layer.build(
    servingLayer(options.client ?? world.runtime, {
      chunkDeadline: options.chunkDeadline ?? Duration.seconds(30),
      maxStreamsPerPublication: options.maxStreamsPerPublication ?? 3,
      moduleStates: options.moduleStates,
      responseDeadline: options.responseDeadline ?? Duration.seconds(30),
      restoreHold: options.restoreHold,
      tenantStatus: options.tenantStatus,
      workloadBindings: options.workloadBindings,
    }),
  );
  return Context.get(context, PublicDocuments);
});

/** The document of an outcome; any other outcome is a test failure. */
const documentOf = (outcome: PublicOutcome) =>
  Predicate.isTagged(outcome, 'Document')
    ? Effect.succeed(outcome)
    : Effect.die(`Expected a document, got ${outcome._tag}`);

const textOf = (outcome: PublicOutcome) =>
  documentOf(outcome).pipe(
    Effect.flatMap(({ body }) => Stream.runCollect(body)),
    Effect.map((chunks) => decoder.decode(Uint8Array.from(chunks.flatMap((chunk) => [...chunk])))),
  );

const isAborted = Schema.is(PublicDocumentStreamAborted);
const abortReasonOf = (failure: PersistenceFailure) => (isAborted(failure) ? failure.reason : undefined);

const request = (
  target: SeededTarget,
  extra: { readonly artifactName?: string; readonly ifNoneMatch?: string } = {},
) => ({
  ...extra,
  method: 'GET',
  publicKey: target.publicKey,
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Channel Publication public documents',
  (suite) => {
    suite.effect('streams the exact stored bytes of the index and of each part with a strong validator', () =>
      Effect.scoped(
        Effect.gen(function* verifyDocuments() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const part = longPart(target, 'part-1');
          const { revisionId } = yield* publishSitemap(world, target, {
            index: indexListing(['part-1.xml'], 'žluťoučký'),
            parts: [{ name: 'part-1.xml', text: part }],
          });
          const documents = yield* documentsOf(world);
          const index = yield* documents.open(request(target));
          const announced = yield* documentOf(index);
          expect(announced.entityTag).toMatch(new RegExp(`^"${revisionId}\\.[0-9a-f]{64}"$`, 'u'));
          expect(announced.byteLength).toBe(
            new TextEncoder().encode(indexListing(['part-1.xml'], 'žluťoučký')).byteLength,
          );
          expect(yield* textOf(index)).toBe(indexListing(['part-1.xml'], 'žluťoučký'));
          const partOutcome = yield* documents.open(request(target, { artifactName: 'part-1.xml' }));
          expect(yield* textOf(partOutcome)).toBe(part);
          // The part of another name, and an address that was never a part, are the same not found.
          expectTagged(yield* documents.open(request(target, { artifactName: 'part-2.xml' })), 'NotFound');
          expectTagged(yield* documents.open(request(target, { artifactName: '../sitemap.xml' })), 'NotFound');
        }),
      ),
    );

    suite.effect('answers a revalidation only after admissibility and never 304 for an invalidated document', () =>
      Effect.scoped(
        Effect.gen(function* verifyRevalidation() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, target, {
            index: indexListing(['part-1.xml'], 'revalidated'),
            parts: [{ name: 'part-1.xml', text: longPart(target, 'p') }],
          });
          const documents = yield* documentsOf(world);
          const first = yield* documentOf(yield* documents.open(request(target)));
          yield* Stream.runDrain(first.body);
          const part = yield* documentOf(yield* documents.open(request(target, { artifactName: 'part-1.xml' })));
          yield* Stream.runDrain(part.body);
          for (const condition of [first.entityTag, `W/${first.entityTag}`, `"other", ${first.entityTag}`, '*']) {
            expectTagged(yield* documents.open(request(target, { ifNoneMatch: condition })), 'NotModified', {
              entityTag: first.entityTag,
            });
          }
          const changed = yield* documentOf(yield* documents.open(request(target, { ifNoneMatch: '"another-tag"' })));
          yield* Stream.runDrain(changed.body);
          yield* world.run(
            `INSERT INTO ${S}.invalidation (tenant_id, target_id, sequence, reason, observed_at, business_intent_key) VALUES ($1, $2, 1, 'MANUAL', now(), 'invalidation-serving')`,
            [target.tenantId, target.targetId],
          );
          expectTagged(yield* documents.open(request(target, { ifNoneMatch: first.entityTag })), 'NotIssued', {
            reason: 'INVALIDATED',
          });
          expectTagged(yield* documents.open(request(target)), 'NotIssued', { reason: 'INVALIDATED' });
          // The direct link of a part, with the validator it was given, is refused as the index is.
          expectTagged(
            yield* documents.open(request(target, { artifactName: 'part-1.xml', ifNoneMatch: part.entityTag })),
            'NotIssued',
            { reason: 'INVALIDATED' },
          );
        }),
      ),
    );

    suite.effect(
      'serves nothing, and revalidates nothing, unless the Tenant, its module state and its publishing bindings admit reads',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyModuleState() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: longPart(target, 'p') }] });
            let state: Parameters<typeof moduleStatesOf>[0] extends (tenantId: string) => infer State ? State : never =
              'active';
            const asked = new Set<string>();
            let served = true;
            let bound = true;
            const documents = yield* documentsOf(world, {
              moduleStates: moduleStatesOf((tenantId) => {
                asked.add(tenantId);
                return state;
              }),
              tenantStatus: tenantStatusOf(() => served),
              workloadBindings: workloadBindingsOf(() => bound),
            });
            const first = yield* documentOf(yield* documents.open(request(target)));
            yield* Stream.runDrain(first.body);
            for (const admitting of ['read_only', 'deprecated'] as const) {
              state = admitting;
              yield* Stream.runDrain((yield* documentOf(yield* documents.open(request(target)))).body);
            }
            for (const refused of [
              'inactive',
              'suspended',
              'quarantined',
              'archived',
              'unreadable',
              undefined,
            ] as const) {
              state = refused;
              expectTagged(yield* documents.open(request(target)), 'Unavailable');
              expectTagged(yield* documents.open(request(target, { ifNoneMatch: first.entityTag })), 'Unavailable');
            }
            expect([...asked]).toEqual([target.tenantId]);

            // A suspended or archived Tenant is not served although its module rows still admit reads.
            state = 'active';
            served = false;
            expectTagged(yield* documents.open(request(target)), 'Unavailable');
            expectTagged(yield* documents.open(request(target, { ifNoneMatch: first.entityTag })), 'Unavailable');
            served = true;

            // A lost machine binding stops the file at once, also for its validator.
            bound = false;
            expectTagged(yield* documents.open(request(target)), 'Unavailable');
            expectTagged(yield* documents.open(request(target, { ifNoneMatch: first.entityTag })), 'Unavailable');
            bound = true;

            // Suspended after the first chunk: the transfer is broken off.
            state = 'active';
            const opened = yield* documentOf(yield* documents.open(request(target, { artifactName: 'part-1.xml' })));
            let seen = 0;
            const aborted = yield* Stream.runForEach(opened.body, () =>
              Effect.sync(() => {
                seen += 1;
                state = 'suspended';
              }),
            ).pipe(Effect.flip);
            expect(abortReasonOf(aborted)).toBe('NO_LONGER_ADMISSIBLE');
            expect(seen).toBe(1);
          }),
        ),
    );

    suite.effect('tells an unknown, malformed and withdrawn address apart from a temporary refusal', () =>
      Effect.scoped(
        Effect.gen(function* verifyStates() {
          const world = yield* makeLifecycleWorld;
          const live = yield* world.seedTarget('SITEMAP');
          const empty = yield* world.seedTarget('SITEMAP');
          const doomed = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, live);
          yield* publishSitemap(world, doomed);
          yield* world.inTenant(doomed.tenantId, (transaction) =>
            world.services(transaction).withdrawal.record({ epoch: 1, targetId: doomed.targetId }),
          );
          const documents = yield* documentsOf(world);
          const states = {
            malformed: [
              'short',
              'a'.repeat(129),
              `${'a'.repeat(31)}%2e`,
              `${'a'.repeat(31)}/`,
              `${'a'.repeat(31)}é`,
              '',
            ],
            unknown: 'b'.repeat(48),
          };
          for (const publicKey of [...states.malformed, states.unknown]) {
            expectTagged(yield* documents.open({ method: 'GET', publicKey }), 'NotFound');
          }
          // Withdrawn is known and gone; it answers exactly as an address that never existed.
          expectTagged(yield* documents.open(request(doomed)), 'NotFound');
          expectTagged(yield* documents.open(request(empty)), 'NotIssued', { reason: 'NOT_ISSUED' });
          for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'get']) {
            expectTagged(yield* documents.open({ method, publicKey: live.publicKey }), 'MethodNotAllowed');
          }
          // A Tenant held for a restore answers nothing it would have served; what the database refuses is answered as before.
          const held = yield* documentsOf(world, { restoreHold: restoreHoldOf(holdText(live.tenantId)) });
          expectTagged(yield* held.open(request(live)), 'Unavailable');
          expectTagged(yield* held.open(request(doomed)), 'NotFound');
          expectTagged(yield* held.open(request(empty)), 'NotIssued', { reason: 'NOT_ISSUED' });
          // Tenants and targets are separate: the key of one never reads the document of another.
          const foreign = yield* documentOf(yield* documents.open(request(live)));
          yield* Stream.runDrain(foreign.body);
        }),
      ),
    );

    suite.effect('answers a document past its evidence bound as temporarily not issued', () =>
      Effect.scoped(
        Effect.gen(function* verifyExpiry() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const now = yield* DateTime.now;
          yield* publishSitemap(world, target, { validUntil: DateTime.add(now, { seconds: 2 }) });
          const documents = yield* documentsOf(world);
          const live = yield* documentOf(yield* documents.open(request(target)));
          yield* Stream.runDrain(live.body);
          yield* Effect.sleep(Duration.millis(2300));
          expectTagged(yield* documents.open(request(target)), 'NotIssued', { reason: 'EVIDENCE_EXPIRED' });
        }),
      ),
    );

    suite.effect('aborts the transfer, never ends it cleanly, when the target is withdrawn after the first chunk', () =>
      Effect.scoped(
        Effect.gen(function* verifyWithdrawalMidStream() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: longPart(target, 'p') }] });
          const documents = yield* documentsOf(world);
          const opened = yield* documentOf(yield* documents.open(request(target, { artifactName: 'part-1.xml' })));
          let seen = 0;
          const aborted = yield* Stream.runForEach(opened.body, () =>
            seen === 0
              ? Effect.sync(() => {
                  seen += 1;
                }).pipe(
                  Effect.andThen(
                    world.inTenant(target.tenantId, (transaction) =>
                      world.services(transaction).withdrawal.record({ epoch: 1, targetId: target.targetId }),
                    ),
                  ),
                )
              : Effect.sync(() => {
                  seen += 1;
                }),
          ).pipe(Effect.flip);
          expect(abortReasonOf(aborted)).toBe('NO_LONGER_ADMISSIBLE');
          expect(seen).toBe(1);
          // The connection and its snapshot were released: no transaction is left open on the database.
          const open = yield* world.select(
            Count,
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
          );
          expect(open[0]?.n).toBe(0);
        }),
      ),
    );

    suite.effect('finishes a started document with its own bytes when a valid successor replaces it', () =>
      Effect.scoped(
        Effect.gen(function* verifyReplacementMidStream() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const oldPart = longPart(target, 'old');
          yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: oldPart }] });
          const documents = yield* documentsOf(world);
          const opened = yield* documentOf(yield* documents.open(request(target, { artifactName: 'part-1.xml' })));
          const pieces: Uint8Array[] = [];
          const onChunk = Effect.fnUntraced(function* onChunk(chunk: Uint8Array) {
            pieces.push(chunk);
            if (pieces.length === 1) {
              yield* publishSitemap(world, target, { parts: [{ name: 'part-2.xml', text: longPart(target, 'new') }] });
            }
          });
          yield* Stream.runForEach(opened.body, onChunk);
          // One snapshot: every byte is the announced revision's, none is the successor's.
          expect(decoder.decode(Uint8Array.from(pieces.flatMap((piece) => [...piece])))).toBe(oldPart);
          const fresh = yield* documentOf(yield* documents.open(request(target, { artifactName: 'part-2.xml' })));
          yield* Stream.runDrain(fresh.body);
          expectTagged(yield* documents.open(request(target, { artifactName: 'part-1.xml' })), 'NotFound');
        }),
      ),
    );

    suite.effect('answers 503 for an outage before the document starts and aborts a transfer cut by one', () =>
      Effect.scoped(
        Effect.gen(function* verifyOutage() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: longPart(target, 'p') }] });
          const down = { value: false };
          const context = yield* Layer.build(servingLayer(outageOf(world.runtime, down)));
          const documents = Context.get(context, PublicDocuments);
          down.value = true;
          // An outage is a retryable temporary refusal and never the answer of a withdrawn or unknown address.
          expectTagged(yield* documents.open(request(target)), 'Unavailable');
          down.value = false;
          const opened = yield* documentOf(yield* documents.open(request(target, { artifactName: 'part-1.xml' })));
          const cut = yield* Stream.runForEach(opened.body, () =>
            Effect.sync(() => {
              down.value = true;
            }),
          ).pipe(Effect.flip);
          expect(abortReasonOf(cut)).toBe('DATABASE_UNAVAILABLE');
        }),
      ),
    );

    suite.effect('is not built with a response limit that the pool cannot carry (#1736)', () =>
      Effect.scoped(
        Effect.gen(function* verifyPoolBound() {
          const world = yield* makeLifecycleWorld;
          for (const maxConcurrentResponses of [0, 4]) {
            const failure = yield* Layer.build(
              configuredServingLayer(world.runtime, {
                databasePoolSize: 4,
                maxConcurrentResponses,
              }),
            ).pipe(Effect.flip);
            expectTagged(failure, 'PublicServingMisconfigured', { databasePoolSize: 4, maxConcurrentResponses });
          }
          const failure = yield* Layer.build(
            configuredServingLayer(world.runtime, { maxStreamsPerPublication: 0 }),
          ).pipe(Effect.flip);
          expectTagged(failure, 'PublicServingMisconfigured', { maxStreamsPerPublication: 0 });
        }),
      ),
    );

    suite.effect('returns the reserved connection when a request is interrupted before it has a document', () =>
      Effect.scoped(
        Effect.gen(function* verifyInterruption() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, target);
          const started = yield* Deferred.make<boolean>();
          const documents = yield* documentsOf(world, { client: stallingLookupOf(world.runtime, started) });
          const pending = yield* documents.open(request(target)).pipe(Effect.forkChild);
          // The request holds its connection and its open snapshot, and the lookup has not answered.
          yield* Deferred.await(started);
          const held = yield* world.select(
            Count,
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
          );
          expect(held[0]?.n).toBe(1);
          yield* Fiber.interrupt(pending);
          const left = yield* world.select(
            Count,
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
          );
          expect(left[0]?.n).toBe(0);
          // The pool is whole again: all four of its connections can be reserved at once.
          const reserved = yield* Effect.scoped(
            Effect.forEach([0, 1, 2, 3], () => world.runtime.reserve, { concurrency: 'unbounded' }),
          ).pipe(withinSeconds(5));
          expect(reserved.length).toBe(4);
          // And every place among the streams is free.
          const normal = yield* documentsOf(world);
          for (const publicKey of [target.publicKey, target.publicKey, target.publicKey]) {
            const outcome = yield* documentOf(yield* normal.open({ method: 'GET', publicKey }));
            yield* Stream.runDrain(outcome.body);
          }
        }),
      ),
    );

    suite.effect('fails the body with DEADLINE_EXCEEDED and releases the connection when a reader is too slow', () =>
      Effect.scoped(
        Effect.gen(function* verifyDeadline() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: longPart(target, 'slow') }] });
          const documents = yield* documentsOf(world, { responseDeadline: Duration.millis(300) });
          const opened = yield* documentOf(yield* documents.open(request(target, { artifactName: 'part-1.xml' })));
          let chunks = 0;
          const aborted = yield* Stream.runForEach(opened.body, () =>
            Effect.gen(function* slowReader() {
              chunks += 1;
              yield* pauseFor(900);
              // The deadline has passed: the snapshot is closed and the connection is back in the pool.
              const open = yield* world.select(
                Count,
                `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
              );
              expect(open[0]?.n).toBe(0);
            }),
          ).pipe(Effect.flip);
          expect(abortReasonOf(aborted)).toBe('DEADLINE_EXCEEDED');
          // The body never ended as a complete file: only the chunk read before the deadline was delivered.
          expect(chunks).toBe(1);
        }),
      ),
    );

    suite.effect(
      'refuses responses beyond the bound at once and lets the rest finish without a second connection',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyBound() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const part = longPart(target, 'bounded');
            yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: part }] });
            const documents = yield* documentsOf(world);
            // Six readers on a pool of four: the first three hold a connection each, the others are refused with 503.
            const outcomes = yield* Effect.forEach(
              [0, 1, 2, 3, 4, 5],
              () => documents.open(request(target, { artifactName: 'part-1.xml' })),
              { concurrency: 'unbounded' },
            );
            const served = outcomes.filter((outcome) => Predicate.isTagged(outcome, 'Document'));
            expect(served.length).toBe(3);
            expect(outcomes.filter((outcome) => Predicate.isTagged(outcome, 'Unavailable')).length).toBe(3);
            // Three streams hold three of four connections; each still asks the gate before every further chunk on the one
            // that is left, so all three finish. A stream that needed a second connection of its own could not.
            const texts = yield* Effect.forEach(served, textOf, { concurrency: 'unbounded' }).pipe(withinSeconds(20));
            expect(texts).toEqual([part, part, part]);
            // Every permit and connection returned: a new response is served.
            const again = yield* documentOf(yield* documents.open(request(target, { artifactName: 'part-1.xml' })));
            expect(yield* textOf(again)).toBe(part);
          }),
        ),
    );

    suite.effect('does not deadlock when more slow readers than the pool size hold their responses', () =>
      Effect.scoped(
        Effect.gen(function* verifySlowReaders() {
          const world = yield* makeLifecycleWorld;
          const target = yield* world.seedTarget('SITEMAP');
          yield* publishSitemap(world, target, {
            parts: [{ name: 'part-1.xml', text: longPart(target, 'slowloris') }],
          });
          const documents = yield* documentsOf(world, { responseDeadline: Duration.millis(600) });
          const reader = Effect.gen(function* slowReader() {
            const outcome = yield* documents.open(request(target, { artifactName: 'part-1.xml' }));
            if (!Predicate.isTagged(outcome, 'Document')) {
              return outcome._tag;
            }
            const aborted = yield* Stream.runForEach(outcome.body, () => pauseFor(1500)).pipe(Effect.flip);
            return abortReasonOf(aborted) ?? 'NOT_ABORTED';
          });
          const results = yield* Effect.forEach([0, 1, 2, 3, 4, 5, 6, 7], () => reader, {
            concurrency: 'unbounded',
          }).pipe(withinSeconds(20));
          expect(results.filter((result) => result === 'DEADLINE_EXCEEDED').length).toBe(3);
          expect(results.filter((result) => result === 'Unavailable').length).toBe(5);
          const open = yield* world.select(
            Count,
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
          );
          expect(open[0]?.n).toBe(0);
        }),
      ),
    );

    suite.effect('keeps the places of the streams for streams and no publication takes them all (#1736)', () =>
      Effect.scoped(
        Effect.gen(function* verifyPlaces() {
          const world = yield* makeLifecycleWorld;
          const slow = yield* world.seedTarget('SITEMAP');
          const other = yield* world.seedTarget('SITEMAP');
          for (const target of [slow, other]) {
            yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: longPart(target, 'places') }] });
          }
          const documents = yield* documentsOf(world, { maxStreamsPerPublication: 2 });
          const part = { artifactName: 'part-1.xml' } as const;
          // Two readers that never drain hold both places of their publication; a third of it is refused at once.
          const held = [
            yield* documentOf(yield* documents.open(request(slow, part))),
            yield* documentOf(yield* documents.open(request(slow, part))),
          ];
          expectTagged(yield* documents.open(request(slow, part)), 'Unavailable');
          // Another publication still streams, and takes the last place.
          const last = yield* documentOf(yield* documents.open(request(other, part)));
          // With every place held, what needs none is still answered: a document in memory, a revalidation, a not found.
          const index = yield* documentOf(yield* documents.open(request(slow)));
          expect(yield* textOf(index)).toBe(indexListing(['part-1.xml']));
          expectTagged(yield* documents.open(request(slow, { ...part, ifNoneMatch: '*' })), 'NotModified', {});
          expectTagged(yield* documents.open(request(other, { artifactName: 'part-9.xml' })), 'NotFound');
          expectTagged(yield* documents.open(request(other, part)), 'Unavailable');
          // A drained stream gives its place back.
          yield* Stream.runDrain(last.body);
          const again = yield* documentOf(yield* documents.open(request(other, part)));
          yield* Stream.runDrain(again.body);
          yield* Effect.forEach(held, ({ body }) => Stream.runDrain(body), { concurrency: 'unbounded', discard: true });
        }),
      ),
    );

    suite.effect(
      'takes the place and the connection of a reader that stalls long before the whole deadline (#1736)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyStall() {
            const world = yield* makeLifecycleWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const part = longPart(target, 'stall');
            yield* publishSitemap(world, target, { parts: [{ name: 'part-1.xml', text: part }] });
            const documents = yield* documentsOf(world, {
              chunkDeadline: Duration.millis(400),
              maxStreamsPerPublication: 1,
            });
            const partRequest = request(target, { artifactName: 'part-1.xml' });
            const stalled = yield* documentOf(yield* documents.open(partRequest));
            expectTagged(yield* documents.open(partRequest), 'Unavailable');
            yield* pauseFor(1200);
            // The stalled reader still holds its body, and neither the place nor the snapshot.
            const open = yield* world.select(
              Count,
              `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
            );
            expect(open[0]?.n).toBe(0);
            const fresh = yield* documentOf(yield* documents.open(partRequest));
            expect(yield* textOf(fresh)).toBe(part);
            const aborted = yield* Stream.runDrain(stalled.body).pipe(Effect.flip);
            expect(abortReasonOf(aborted)).toBe('DEADLINE_EXCEEDED');
          }),
        ),
    );
  },
);
