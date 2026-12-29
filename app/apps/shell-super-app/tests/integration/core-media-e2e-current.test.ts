import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer } from '../support/access-admin-real-gate-fixture.ts';
import {
  observeContent,
  observeOutcome,
  observeOutcomes,
} from '../../../../scripts/integration/support/core-media-observations.mts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import {
  bytesOf,
  currentOf,
  digestOf,
  downloadOf,
  failureTagOf,
  metadataOf,
  needed,
  patternBytes,
  putBytes,
  refOf,
  requireFaultInjection,
  reserve,
  rowOf,
  rowsOf,
  simulateRecordedPin,
  textOf,
} from '../support/core-media-e2e-steps.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED on the real composition (#1446, rows 6-7 of the #1428 minimal acceptance, Core side):
 * the Core owner Current V1 read (`core.media.asset-current.read`) through the governed Read runtime, over a cloned
 * PostgreSQL, the integration SpiceDB (grants are the real people commands) and the real S3 adapter on an
 * S3-compatible EMULATOR (MinIO, NOT R2). The Shell receiver that serves this read to Catalog, and Catalog's own
 * assignments, are covered by the sibling suite and its NOT VERIFIED rows.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

const uploaderCapabilities = [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm];

const person = (world: MediaE2eWorld, name: string): E2eActor => {
  const actor = world.people.get(name);
  if (actor === undefined) {
    throw new Error(`The world has no ${name}`);
  }
  return actor;
};

const currentKindsOf = (world: MediaE2eWorld, asker: E2eActor, ref: ReturnType<typeof refOf>) =>
  currentOf(world, asker, [ref]).pipe(Effect.map(({ entries }) => entries.map(({ kind }) => kind)));

const readyAsset = Effect.fn('CoreMediaE2e.readyCurrentAsset')(function* readyAsset(
  world: MediaE2eWorld,
  edge: Effect.Success<MediaE2eWorld['shell']>,
  bytes: Uint8Array<ArrayBuffer>,
  key: string,
) {
  const uploader = person(world, 'uploader');
  const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: key })).mediaAssetRef.resourceId;
  expect((yield* putBytes(edge, uploader, id, bytes)).status).toBe(200);
  return id;
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end: the owner Current V1 (rows 6-7, Core side)',
  (suite) => {
    suite.effect(
      'row 6: an authorized, confirmed asset has exactly one Current V1, revision 1, with its exact identity; a new upload creates no V2 and moves nothing',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* currentV1() {
              const uploader = person(world, 'uploader');
              const asker = person(world, 'currentOnly');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(asker, [MEDIA_CAPABILITIES.current]);
              const edge = yield* world.shell;
              const first = bytesOf('the first asset');
              const second = bytesOf('the second and different asset');
              const a = yield* readyAsset(world, edge, first, 'current-a');
              const b = yield* readyAsset(world, edge, second, 'current-b');
              const refA = refOf(world.tenantId, a);
              const refB = refOf(world.tenantId, b);

              // Two distinct assets in one request: each ref is answered by its own entry, in request order.
              const answer = yield* currentOf(world, asker, [refA, refB]);
              observeOutcomes(
                ctx,
                'Current V1 kind of two ready assets',
                ['AVAILABLE', 'AVAILABLE'],
                answer.entries.map(({ kind }) => kind),
              );
              observeOutcomes(
                ctx,
                'Current V1 revision of two ready assets',
                [1, 1],
                answer.entries.map((entry) => (entry.kind === 'AVAILABLE' ? entry.current.revision : 'none')),
              );
              expect(answer.entries).toEqual([
                { current: { resourceRef: refA, revision: 1 }, kind: 'AVAILABLE', resourceRef: refA },
                { current: { resourceRef: refB, revision: 1 }, kind: 'AVAILABLE', resourceRef: refB },
              ]);
              // Reversed, the answers are reversed: an identity is never swapped for another.
              const reversed = yield* currentOf(world, asker, [refB, refA]);
              observeOutcomes(
                ctx,
                'Current V1 asked in reverse order, asset of each entry',
                [b, a].map((id) => id.replaceAll('-', '')),
                reversed.entries.map(({ resourceRef }) => resourceRef.resourceId.replaceAll('-', '')),
              );
              // No revisionId, no storage value, no V2 anywhere in the answer.
              const text = JSON.stringify(answer);
              observeOutcome(
                ctx,
                'Current V1 answer names a revision id, a storage value or a V2',
                false,
                /revisionId|storage|s3:|core-media\/v1|"revision":2/u.test(text),
              );

              // The Current capability grants no metadata and no bytes of its own.
              observeOutcome(ctx, 'metadata, Current capability only', 403, (yield* metadataOf(edge, asker, a)).status);
              observeOutcome(ctx, 'download, Current capability only', 403, (yield* downloadOf(edge, asker, a)).status);

              // Later uploads change nothing about A: the same answer, the same bytes, and no version store exists.
              yield* readyAsset(world, edge, bytesOf('a third upload'), 'current-c');
              const later = (yield* currentOf(world, asker, [refA])).entries;
              observeOutcomes(
                ctx,
                'Current V1 revision after a later upload',
                [1],
                later.map((entry) => (entry.kind === 'AVAILABLE' ? entry.current.revision : entry.kind)),
              );
              expect(later).toEqual([answer.entries[0]]);
              const owner = person(world, 'owner');
              observeContent(ctx, 'first asset after later uploads', first, (yield* downloadOf(edge, owner, a)).bytes);
              // Core Search keeps its own staff version ledger (search_*); it stores no media version.
              const stores = yield* world.admin
                .unsafe<{ readonly table_name: string }>(
                  `select table_name from information_schema.tables where table_schema = 'core'
                      and (table_name ilike '%document%' or table_name ilike '%version%' or table_name ilike '%revision%current%')
                      and table_name not like 'search\\_%'`,
                )
                .pipe(Effect.orDie);
              observeOutcome(ctx, 'media version tables in Core', 0, stores.length);
              // No link or assignment appeared by itself: an upload targets nothing.
              const links = yield* world.admin
                .unsafe<{ readonly count: string }>('select count(*)::text as count from core.media_links')
                .pipe(Effect.orDie);
              observeOutcome(ctx, 'media links after three uploads', '0', links[0]?.count ?? 'MISSING');
              observeOutcome(ctx, 'asset rows after three uploads', 3, (yield* rowsOf(world)).length);
            }),
          ),
        ),
    );

    suite.effect(
      'row 7: a refused, absent, foreign, unconfirmed, size-changed or unreachable asset is never AVAILABLE, nor is a replaced or unpinned one, and each kind keeps its own meaning (CONTROLLED FAULT INJECTION: provider unreachable, out-of-band replacement, recorded pin removed)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* neverAvailable() {
              const { faults } = yield* requireFaultInjection(ctx, world);
              const uploader = person(world, 'uploader');
              const asker = person(world, 'currentOnly');
              const outsider = person(world, 'outsider');
              const foreignOwner = yield* needed(world.foreign.get('owner'), 'foreign owner');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(asker, [MEDIA_CAPABILITIES.current]);
              const edge = yield* world.shell;
              const bytes = patternBytes(4099);
              const ready = yield* readyAsset(world, edge, bytes, 'never-ready');
              const reserved = (yield* reserve(world, uploader, bytesOf('never uploaded'), {
                idempotencyKey: 'never-reserved',
              })).mediaAssetRef.resourceId;
              const unknown = '8d0e5b0e-2c61-4f43-a5a3-5f7b3c0d9a11';
              const refs = [ready, reserved, unknown].map((id) => refOf(world.tenantId, id));

              const kinds = (yield* currentOf(world, asker, refs)).entries.map(({ kind }) => kind);
              observeOutcomes(
                ctx,
                'Current of a ready, an unconfirmed and an unknown asset',
                ['AVAILABLE', 'CURRENT_UNVERIFIED', 'ABSENT'],
                kinds,
              );

              // A foreign tenant's ref is the answer an unknown id gets, and its own person cannot read this tenant's.
              const foreignAsk = yield* currentOf(world, foreignOwner, [refOf(foreignOwner.tenantId, ready)]);
              observeOutcomes(
                ctx,
                'Current asked from a foreign tenant',
                ['ABSENT'],
                foreignAsk.entries.map(({ kind }) => kind),
              );

              // Without the capability the whole call is refused: no entry, hence nothing available.
              observeOutcome(
                ctx,
                'Current without the capability',
                'ReadPermissionDenied',
                yield* failureTagOf(currentOf(world, outsider, refs.slice(0, 1))),
              );

              // The provider cannot be reached: UNAVAILABLE for the ready asset, never AVAILABLE and never ABSENT.
              faults.setRules([{ fault: { kind: 'reset-before' }, method: 'HEAD', times: 50 }]);
              const outage = yield* currentOf(world, asker, refs.slice(0, 1));
              faults.setRules([]);
              observeOutcomes(
                ctx,
                'Current during an injected provider outage',
                ['UNAVAILABLE'],
                outage.entries.map(({ kind }) => kind),
              );

              // The stored object is replaced by another size: Current no longer vouches for the asset.
              yield* world.replaceStoredObject(ready, bytesOf('x'.repeat(10)));
              const corrupt = yield* currentOf(world, asker, refs.slice(0, 1));
              observeOutcomes(
                ctx,
                'Current of a stored object of another size',
                ['CURRENT_UNVERIFIED'],
                corrupt.entries.map(({ kind }) => kind),
              );
              observeOutcome(
                ctx,
                'that answer names the sealed SHA-256',
                false,
                textOf(new TextEncoder().encode(JSON.stringify(corrupt))).includes(digestOf(bytes)),
              );

              // Other bytes of the same length: only the pin recorded at confirm can tell, and it no longer matches.
              const readyKinds = currentKindsOf(world, asker, refOf(world.tenantId, ready));
              yield* world.replaceStoredObject(
                ready,
                bytes.map((byte, index) => (index === 4000 ? (byte + 1) % 256 : byte)),
              );
              observeOutcomes(ctx, 'Current of a same length substitute', ['CURRENT_UNVERIFIED'], yield* readyKinds);
              // The confirmed bytes are back, so the recorded pin matches again: nothing was written in between.
              yield* world.replaceStoredObject(ready, bytes);
              observeOutcomes(ctx, 'Current of the confirmed bytes again', ['AVAILABLE'], yield* readyKinds);
              // A row confirmed before pins were recorded: even the original bytes are not vouched for by size alone.
              expect(yield* simulateRecordedPin(world, ready, null)).toHaveLength(1);
              observeOutcomes(
                ctx,
                'Current of a row without a recorded pin',
                ['CURRENT_UNVERIFIED'],
                yield* readyKinds,
              );
              const unpinned = yield* rowOf(world, ready);
              observeOutcome(ctx, 'row after those answers', 'ready', unpinned?.processing_status ?? 'MISSING');
              observeOutcome(
                ctx,
                'Current recorded a pin of its own',
                false,
                unpinned?.storage_object_version_ref !== null,
              );
            }),
          ),
        ),
    );

    suite.effect(
      'row 7: SpiceDB UNAVAILABLE refuses the Current read as a whole (CONTROLLED FAULT INJECTION: engine partition)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* engineDown() {
              const injection = yield* requireFaultInjection(ctx, world);
              const uploader = person(world, 'uploader');
              const asker = person(world, 'currentOnly');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(asker, [MEDIA_CAPABILITIES.current]);
              const edge = yield* world.shell;
              const id = yield* readyAsset(world, edge, bytesOf('current needs the engine'), 'engine-current');
              injection.engine.setDown(true);
              const unavailable = yield* failureTagOf(currentOf(world, asker, [refOf(world.tenantId, id)]));
              injection.engine.setDown(false);
              observeOutcome(
                ctx,
                'Current during an injected engine partition',
                'ReadPermissionUnavailable',
                unavailable,
              );
            }),
          ),
        ),
    );
  },
);
