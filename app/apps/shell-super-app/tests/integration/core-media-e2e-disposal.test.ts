import { Effect, Fiber } from 'effect';
import type { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import {
  deriveMediaDisposalMarkerKey,
  deriveMediaStorageKey,
} from '../../../../packages/core-runtime/src/media/storage-key.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { observeOutcome } from '../../../../scripts/integration/support/core-media-observations.mts';
import { accessAdminTemplateLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld, ShellEdge } from '../support/core-media-e2e-fixture.ts';
import {
  bytesOf,
  confirmOverHttp,
  disposalDecision,
  disposeOverHttp,
  downloadOf,
  needed,
  patternBytes,
  putBytes,
  requireFaultInjection,
  reserveOverHttp,
  textOf,
} from '../support/core-media-e2e-steps.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED on the real composition (#1558, ADR-0042): content disposal through the real
 * `POST /core/media/assets/:id/disposal` route of the production Shell, with the real Actions, the real gate, real
 * PostgreSQL and the real S3 adapter on an S3-compatible EMULATOR (MinIO, NOT R2). Every provider fault is injected by
 * the relay between the Shell and the emulator; a failed record is injected by a trigger in the case's own database.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

const uploaderCapabilities = [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm];
const disposerCapabilities = [MEDIA_CAPABILITIES.dispose, MEDIA_CAPABILITIES.recordDisposal];

const MEDIA_ID = /"resourceId":"(?<id>[0-9a-f-]{36})"/u;

/** An uploader, a person who may dispose and a reader of one world, on a running Shell. */
const openScene = Effect.fn('CoreMediaDisposalE2e.scene')(function* openScene(world: MediaE2eWorld) {
  const uploader = yield* needed(world.people.get('uploader'), 'uploader');
  const disposer = yield* needed(world.people.get('metadataOnly'), 'disposer');
  const reader = yield* needed(world.people.get('downloader'), 'downloader');
  yield* world.grant(uploader, uploaderCapabilities);
  yield* world.grant(disposer, disposerCapabilities);
  yield* world.grant(reader, [MEDIA_CAPABILITIES.metadata, MEDIA_CAPABILITIES.download]);
  const edge = yield* world.shell;
  return { disposer, edge, reader, uploader };
});

const keysOf = (world: MediaE2eWorld, mediaAssetId: string) => {
  const identity = { mediaAssetId, tenantId: world.tenantId };
  return { content: deriveMediaStorageKey(identity), marker: deriveMediaDisposalMarkerKey(identity) };
};

const isStored = (world: MediaE2eWorld, key: ReturnType<typeof deriveMediaStorageKey>) =>
  world.storage.stat(key).pipe(
    Effect.as(true),
    Effect.catchTag('ObjectStorageObjectMissing', () => Effect.succeed(false)),
    Effect.orDie,
  );

/** A reservation, and with `send` its bytes, sealed. */
const newAsset = Effect.fn('CoreMediaDisposalE2e.asset')(function* newAsset(
  edge: ShellEdge,
  uploader: E2eActor,
  name: string,
  options: { readonly reservedOnly?: boolean } = {},
) {
  const bytes = patternBytes(4096 + name.length);
  const reserved = yield* reserveOverHttp(edge, uploader, bytes, {
    displayFilename: `${name}.pdf`,
    idempotencyKey: `${name}-reserve`,
  });
  expect(reserved.status, textOf(reserved.bytes)).toBe(200);
  const id = yield* needed(MEDIA_ID.exec(textOf(reserved.bytes))?.groups?.['id'], 'reserved asset id');
  if (options.reservedOnly !== true) {
    expect((yield* putBytes(edge, uploader, id, bytes)).status).toBe(200);
  }
  return { bytes, id };
});

const disposalRow = (world: MediaE2eWorld, mediaAssetId: string) =>
  world.admin
    .unsafe<{ readonly executed: boolean; readonly status: string }>(
      `select status, executed_at is not null as executed from core.media_asset_disposals
        where tenant_id = $1 and media_asset_id = $2`,
      [world.tenantId, mediaAssetId],
    )
    .pipe(
      Effect.map((rows) => rows[0]),
      Effect.orDie,
    );

type FaultRelay = Option.Option.Value<MediaE2eWorld['faultInjection']>['faults'];

/**
 * CONTROLLED FAULT INJECTION: holds the next provider request of this method on the key. `held` waits until one is
 * there; `release` lets it reach the provider, and is run at the end of the case whatever happens.
 */
const holdRequest = Effect.fn('CoreMediaDisposalE2e.hold')(function* holdRequest(
  world: MediaE2eWorld,
  relay: FaultRelay,
  method: 'GET' | 'PUT',
  key: string,
) {
  let forward: (() => void) | null = null;
  relay.setRules([
    {
      fault: {
        held: (next) => {
          forward = next;
        },
        kind: 'hold',
      },
      method,
      pathIncludes: key,
    },
  ]);
  const release = Effect.sync(() => {
    forward?.();
    forward = null;
  });
  yield* Effect.addFinalizer(() => release);
  const held: Effect.Effect<void> = Effect.suspend(() =>
    forward === null
      ? world.admin.unsafe('select pg_sleep(0.05)').pipe(Effect.orDie, Effect.andThen(held))
      : Effect.void,
  );
  return { held, release };
});

const answerOf = (world: MediaE2eWorld, mediaAssetId: string, status: string) => ({
  copies: 'not_covered',
  mediaAssetRef: {
    moduleId: 'core.media',
    resourceId: mediaAssetId,
    resourceType: 'core.media.asset',
    tenantId: world.tenantId,
  },
  status,
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media content disposal end to end: erase, refuse, fail, resume, race',
  (suite) => {
    suite.effect('erases the content, keeps the marker, and verifies again on a repeat', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* erase() {
            const { disposer, edge, reader, uploader } = yield* openScene(world);
            const { bytes, id } = yield* newAsset(edge, uploader, 'erase');
            const keys = keysOf(world, id);
            expect(yield* isStored(world, keys.content)).toBe(true);

            const disposed = yield* disposeOverHttp(edge, disposer, id, 'erase-1');
            observeOutcome(ctx, 'disposal status', 200, disposed.status);
            expect(disposed.json).toEqual(answerOf(world, id, 'succeeded'));
            expect(yield* isStored(world, keys.content)).toBe(false);
            expect(yield* isStored(world, keys.marker)).toBe(true);
            expect(yield* disposalRow(world, id)).toEqual({ executed: true, status: 'succeeded' });

            // Every way back to the bytes is closed.
            observeOutcome(ctx, 'download after disposal', 410, (yield* downloadOf(edge, reader, id)).status);
            observeOutcome(ctx, 'upload after disposal', 410, (yield* putBytes(edge, uploader, id, bytes)).status);
            observeOutcome(
              ctx,
              'confirm after disposal',
              410,
              (yield* confirmOverHttp(edge, uploader, id, 'erase-confirm')).status,
            );
            expect(yield* isStored(world, keys.content)).toBe(false);

            // The same key and a new key both verify again; content that came back is erased again.
            yield* world.replaceStoredObject(id, bytes);
            expect(yield* isStored(world, keys.content)).toBe(true);
            const replayed = yield* disposeOverHttp(edge, disposer, id, 'erase-1');
            expect(replayed.json).toEqual(answerOf(world, id, 'succeeded'));
            expect(yield* isStored(world, keys.content)).toBe(false);
            expect((yield* disposeOverHttp(edge, disposer, id, 'erase-2')).json).toEqual(
              answerOf(world, id, 'succeeded'),
            );

            // The same key with another body, and another decision under a new key, are conflicts.
            expect((yield* disposeOverHttp(edge, disposer, id, 'erase-1', disposalDecision(2))).status).toBe(409);
            expect((yield* disposeOverHttp(edge, disposer, id, 'erase-3', disposalDecision(2))).status).toBe(409);
          }),
        ),
      ),
    );

    suite.effect('erases nothing for a caller who may not both dispose and record, or for a refused request', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* refusals() {
            const { disposer, edge, reader, uploader } = yield* openScene(world);
            const requestOnly = yield* needed(world.people.get('currentOnly'), 'request-only person');
            const recordOnly = yield* needed(world.people.get('outsider'), 'record-only person');
            yield* world.grant(requestOnly, [MEDIA_CAPABILITIES.dispose]);
            yield* world.grant(recordOnly, [MEDIA_CAPABILITIES.recordDisposal]);
            const { id } = yield* newAsset(edge, uploader, 'refusals');
            const keys = keysOf(world, id);
            const untouched = Effect.gen(function* untouched() {
              expect(yield* isStored(world, keys.content)).toBe(true);
              expect(yield* isStored(world, keys.marker)).toBe(false);
            });

            observeOutcome(ctx, 'anonymous', 401, (yield* disposeOverHttp(edge, undefined, id, 'anonymous')).status);
            observeOutcome(ctx, 'no idempotency key', 428, (yield* disposeOverHttp(edge, disposer, id, null)).status);
            observeOutcome(
              ctx,
              'no dispose capability',
              403,
              (yield* disposeOverHttp(edge, uploader, id, 'no-capability')).status,
            );
            observeOutcome(
              ctx,
              'record capability only',
              403,
              (yield* disposeOverHttp(edge, recordOnly, id, 'record-only')).status,
            );
            const held = disposalDecision(1, [{ blockerRef: 'hold-1', kind: 'LEGAL_HOLD' }]);
            expect((yield* disposeOverHttp(edge, disposer, id, 'held', held)).status).toBe(409);
            const stranger = yield* needed(world.foreign.get('owner'), 'foreign owner');
            expect((yield* disposeOverHttp(edge, stranger, id, 'foreign')).status).toBe(404);
            yield* untouched;
            expect(yield* disposalRow(world, id)).toBeUndefined();
            expect((yield* downloadOf(edge, reader, id)).status).toBe(200);

            // Without the record capability the request changes nothing: nothing is withheld, cleared or erased.
            expect((yield* disposeOverHttp(edge, requestOnly, id, 'request-only')).status).toBe(403);
            yield* untouched;
            expect(yield* disposalRow(world, id)).toBeUndefined();
            expect((yield* downloadOf(edge, reader, id)).status).toBe(200);

            // Someone who may do both disposes of it.
            expect((yield* disposeOverHttp(edge, disposer, id, 'both')).json).toEqual(answerOf(world, id, 'succeeded'));
            expect(yield* isStored(world, keys.content)).toBe(false);
          }),
        ),
      ),
    );

    suite.effect('records blocked, partial, indeterminate and technical failures, and a retry resumes each', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* faults() {
            const { faults: relay } = yield* requireFaultInjection(ctx, world);
            const { disposer, edge, uploader } = yield* openScene(world);
            const cases = [
              {
                expected: 'blocked',
                name: 'blocked',
                rules: [{ fault: { code: 'AccessDenied', kind: 'status', status: 403 }, method: 'DELETE' }],
              },
              {
                // The provider says it removed the object and kept it.
                expected: 'partial',
                name: 'partial',
                rules: [{ fault: { code: 'none', kind: 'status', status: 204 }, method: 'DELETE' }],
              },
              {
                expected: 'indeterminate',
                name: 'unanswered',
                rules: [{ fault: { kind: 'reset-before' }, method: 'DELETE' }],
              },
              {
                expected: 'technical_failed',
                name: 'listing-down',
                rules: [{ fault: { kind: 'reset-before' }, method: 'GET', times: 100 }],
              },
              {
                // The marker cannot be written, so nothing is erased.
                expected: 'technical_failed',
                name: 'provider-down',
                rules: [{ fault: { code: 'InternalError', kind: 'status', status: 500 }, method: 'PUT', times: 100 }],
              },
            ] as const;
            for (const { expected, name, rules } of cases) {
              const { id } = yield* newAsset(edge, uploader, name);
              const keys = keysOf(world, id);
              relay.setRules(rules);
              const failed = yield* disposeOverHttp(edge, disposer, id, `${name}-1`);
              relay.setRules([]);
              expect(failed.json, name).toEqual(answerOf(world, id, expected));
              observeOutcome(
                ctx,
                `${name}, recorded status`,
                expected,
                (yield* disposalRow(world, id))?.status ?? 'MISSING',
              );
              expect(yield* disposalRow(world, id), name).toEqual({ executed: true, status: expected });
              expect(yield* isStored(world, keys.content), name).toBe(true);
              // Released: the same request resumes it.
              const retried = yield* disposeOverHttp(edge, disposer, id, `${name}-1`);
              expect(retried.json, name).toEqual(answerOf(world, id, 'succeeded'));
              expect(yield* isStored(world, keys.content), name).toBe(false);
              expect(yield* disposalRow(world, id), name).toEqual({ executed: true, status: 'succeeded' });
            }
          }),
        ),
      ),
    );

    suite.effect('resumes a disposal whose erasure happened and whose record was lost', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* lostRecord() {
            const { disposer, edge, uploader } = yield* openScene(world);
            const { id } = yield* newAsset(edge, uploader, 'lost-record');
            const keys = keysOf(world, id);
            // CONTROLLED FAULT INJECTION: every update of the disposal fails, so only the outcome cannot be recorded.
            yield* world.admin
              .unsafe(
                `create function core.e2e_refuse_disposal_update() returns trigger language plpgsql as
                 $$ begin raise exception 'controlled fault injection'; end $$`,
              )
              .pipe(Effect.orDie);
            yield* world.admin
              .unsafe(
                `create trigger e2e_refuse_disposal_update before update on core.media_asset_disposals
                   for each row execute function core.e2e_refuse_disposal_update()`,
              )
              .pipe(Effect.orDie);
            const lost = yield* disposeOverHttp(edge, disposer, id, 'lost-1');
            expect(lost.status).toBeGreaterThanOrEqual(500);
            observeOutcome(ctx, 'content after lost record', false, yield* isStored(world, keys.content));
            observeOutcome(
              ctx,
              'row after lost record',
              'requested',
              (yield* disposalRow(world, id))?.status ?? 'MISSING',
            );
            expect(yield* disposalRow(world, id)).toEqual({ executed: false, status: 'requested' });

            yield* world.admin
              .unsafe('drop trigger e2e_refuse_disposal_update on core.media_asset_disposals')
              .pipe(Effect.orDie);
            expect((yield* disposeOverHttp(edge, disposer, id, 'lost-1')).json).toEqual(
              answerOf(world, id, 'succeeded'),
            );
            expect(yield* disposalRow(world, id)).toEqual({ executed: true, status: 'succeeded' });
          }),
        ),
      ),
    );

    suite.effect('settles concurrent calls, under one key and under several, to one succeeded disposal', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* concurrent() {
            const { disposer, edge, uploader } = yield* openScene(world);
            const { id } = yield* newAsset(edge, uploader, 'concurrent');
            const answers = yield* Effect.all(
              ['same', 'same', 'other-1', 'other-2'].map((key) => disposeOverHttp(edge, disposer, id, key)),
              { concurrency: 'unbounded' },
            );
            // A loser may be told to retry; none is told of another outcome than the content being gone.
            for (const answer of answers) {
              expect([200, 409, 503]).toContain(answer.status);
              if (answer.status === 200) {
                expect(answer.json).toEqual(answerOf(world, id, 'succeeded'));
              }
            }
            expect(answers.map((answer) => answer.json)).toContainEqual(answerOf(world, id, 'succeeded'));
            observeOutcome(
              ctx,
              'content after concurrent calls',
              false,
              yield* isStored(world, keysOf(world, id).content),
            );
            // Whatever attempt was recorded last, the next call proves the content gone.
            expect((yield* disposeOverHttp(edge, disposer, id, 'after')).json).toEqual(
              answerOf(world, id, 'succeeded'),
            );
            expect(yield* disposalRow(world, id)).toEqual({ executed: true, status: 'succeeded' });
          }),
        ),
      ),
    );

    suite.effect('erases again the bytes of a PUT that the provider commits after the erasure succeeded', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* putInFlight() {
            const { faults: relay } = yield* requireFaultInjection(ctx, world);
            const { disposer, edge, uploader } = yield* openScene(world);
            const { bytes, id } = yield* newAsset(edge, uploader, 'put-race', { reservedOnly: true });
            const keys = keysOf(world, id);
            const hold = yield* holdRequest(world, relay, 'PUT', keys.content);
            const put = yield* Effect.forkChild(putBytes(edge, uploader, id, bytes));
            yield* hold.held;

            expect((yield* disposeOverHttp(edge, disposer, id, 'put-race-1')).json).toEqual(
              answerOf(world, id, 'succeeded'),
            );
            yield* hold.release;
            observeOutcome(ctx, 'late upload answer', 410, (yield* Fiber.join(put)).status);
            observeOutcome(ctx, 'content after late upload', false, yield* isStored(world, keys.content));
            const [row] = yield* world.admin
              .unsafe<{ readonly processing_status: string; readonly sealed_at: Date | null }>(
                'select processing_status, sealed_at from core.media_assets where media_asset_id = $1',
                [id],
              )
              .pipe(Effect.orDie);
            expect(row).toEqual({ processing_status: 'uploaded', sealed_at: null });
          }),
        ),
      ),
    );

    suite.effect('lowers a succeeded record when the late PUT cannot be erased, and a repeat restores it', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* unerasedPut() {
            const { faults: relay } = yield* requireFaultInjection(ctx, world);
            const { disposer, edge, uploader } = yield* openScene(world);
            const { bytes, id } = yield* newAsset(edge, uploader, 'put-kept', { reservedOnly: true });
            const keys = keysOf(world, id);
            const hold = yield* holdRequest(world, relay, 'PUT', keys.content);
            const put = yield* Effect.forkChild(putBytes(edge, uploader, id, bytes));
            yield* hold.held;

            expect((yield* disposeOverHttp(edge, disposer, id, 'put-kept-1')).json).toEqual(
              answerOf(world, id, 'succeeded'),
            );
            // CONTROLLED FAULT INJECTION: the provider refuses to remove what the held PUT is about to commit.
            relay.setRules([{ fault: { code: 'AccessDenied', kind: 'status', status: 403 }, method: 'DELETE' }]);
            yield* hold.release;
            observeOutcome(ctx, 'kept late upload answer', 410, (yield* Fiber.join(put)).status);
            relay.setRules([]);
            observeOutcome(ctx, 'content kept by the provider', true, yield* isStored(world, keys.content));
            observeOutcome(ctx, 'lowered status', 'blocked', (yield* disposalRow(world, id))?.status ?? 'MISSING');
            expect(yield* disposalRow(world, id)).toEqual({ executed: true, status: 'blocked' });

            expect((yield* disposeOverHttp(edge, disposer, id, 'put-kept-2')).json).toEqual(
              answerOf(world, id, 'succeeded'),
            );
            expect(yield* isStored(world, keys.content)).toBe(false);
            expect(yield* disposalRow(world, id)).toEqual({ executed: true, status: 'succeeded' });
          }),
        ),
      ),
    );

    suite.effect('does not seal an asset whose disposal was accepted while its confirm was reading it', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* confirmInFlight() {
            const { faults: relay } = yield* requireFaultInjection(ctx, world);
            const { disposer, edge, uploader } = yield* openScene(world);
            const { id } = yield* newAsset(edge, uploader, 'confirm-race', { reservedOnly: true });
            const keys = keysOf(world, id);
            // The bytes arrived and their answer was lost: the object is there, the row still `uploaded`.
            yield* world.replaceStoredObject(id, patternBytes(4096 + 'confirm-race'.length));
            const hold = yield* holdRequest(world, relay, 'GET', keys.content);
            const confirm = yield* Effect.forkChild(confirmOverHttp(edge, uploader, id, 'confirm-race'));
            yield* hold.held;

            expect((yield* disposeOverHttp(edge, disposer, id, 'confirm-race-1')).json).toEqual(
              answerOf(world, id, 'succeeded'),
            );
            yield* hold.release;
            observeOutcome(ctx, 'confirm racing a disposal', 410, (yield* Fiber.join(confirm)).status);
            expect(yield* isStored(world, keys.content)).toBe(false);
            expect(yield* disposalRow(world, id)).toEqual({ executed: true, status: 'succeeded' });
          }),
        ),
      ),
    );

    suite.effect('disposes of an asset that never received a byte', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* empty() {
            const { disposer, edge, uploader } = yield* openScene(world);
            const { id } = yield* newAsset(edge, uploader, 'empty', { reservedOnly: true });
            expect((yield* disposeOverHttp(edge, disposer, id, 'empty-1')).json).toEqual(
              answerOf(world, id, 'succeeded'),
            );
            observeOutcome(
              ctx,
              'upload to disposed reservation',
              410,
              (yield* putBytes(edge, uploader, id, bytesOf('late'))).status,
            );
            expect(yield* isStored(world, keysOf(world, id).content)).toBe(false);
          }),
        ),
      ),
    );
  },
);
