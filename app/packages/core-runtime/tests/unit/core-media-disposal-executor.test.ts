import { Effect, Option, Ref, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';

import type { RequestAssetDisposalResult } from '../../src/media/disposal-contract.ts';
import { disposalAttemptKey, disposeMediaContent, executeMediaDisposal } from '../../src/media/disposal-executor.ts';
import type { MediaDisposalFinding } from '../../src/media/disposal-proof.ts';
import { MediaUnavailable, mediaUnavailable } from '../../src/media/errors.ts';
import { TenantMediaAssetKeySchema, mediaAssetRefFor } from '../../src/media/identity.ts';
import { ObjectStorage, ObjectStorageNetworkError, ObjectStorageObjectExists } from '../../src/media/object-storage.ts';
import type { EraseResult, ObjectStorageService } from '../../src/media/object-storage.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { makeInMemoryObjectStorage, withObjectStorageFaults } from '../../src/testing/media-object-storage.ts';
import type { ObjectStorageFaultRule } from '../../src/testing/media-object-storage.ts';

/*
 * The disposal executor over the in-memory provider double: the marker before the erase, what each provider answer is
 * reported as, and that nothing is erased before the request and the admission of the recorder both answered.
 */

const identity = Schema.decodeUnknownSync(TenantMediaAssetKeySchema)({
  mediaAssetId: '00000000-0000-4000-8000-0000000000a1',
  tenantId: '00000000-0000-4000-8000-000000000001',
});
const mediaAssetRef = mediaAssetRefFor(identity);
const storageKey = deriveMediaStorageKey(identity);
const markerKey = deriveMediaDisposalMarkerKey(identity);
const content = new TextEncoder().encode('content that must be gone');
const storageProvider = 'in-memory-test-double';

const networkError = new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'injected' });

const stored = Effect.fn('DisposalExecutorTest.stored')(function* stored() {
  const storage = yield* makeInMemoryObjectStorage();
  yield* storage.service.put({ body: Stream.make(content), contentType: 'application/pdf', key: storageKey });
  const before = (yield* storage.calls).length;
  const calls = storage.calls.pipe(
    Effect.map((all) => all.slice(before).map(({ key, operation }) => `${operation} ${key}`)),
  );
  return { calls, storage };
});

const execute = (service: ObjectStorageService, provider: string = storageProvider) =>
  executeMediaDisposal({ mediaAssetRef, storageProvider: provider }).pipe(
    Effect.provideService(ObjectStorage, service),
  );

const faultyOver = (service: ObjectStorageService, rules: readonly ObjectStorageFaultRule[]) =>
  withObjectStorageFaults(rules).pipe(Effect.provideService(ObjectStorage, service));

it.effect('writes the marker, then erases the one content key, and reports succeeded', () =>
  Effect.gen(function* erases() {
    const { calls, storage } = yield* stored();
    expect(yield* execute(storage.service)).toEqual({ status: 'succeeded', storageKey });
    expect(yield* calls).toEqual([`stat ${markerKey}`, `put ${markerKey}`, `erase ${storageKey}`]);
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
    const marker = Option.getOrThrow(yield* storage.peek(markerKey));
    expect(new TextDecoder().decode(marker)).toBe('ontos.core-media.disposed.v1\n');
    // A repeat verifies again, is the same answer and writes no second marker.
    expect(yield* execute(storage.service)).toEqual({ status: 'succeeded', storageKey });
    expect((yield* calls).slice(3)).toEqual([`stat ${markerKey}`, `erase ${storageKey}`]);
  }),
);

it.effect('takes a marker that is already written as written', () =>
  Effect.gen(function* markedBefore() {
    const { storage } = yield* stored();
    const exists = new ObjectStorageObjectExists({ code: 'object_storage_object_exists', reason: 'injected' });
    const service = yield* faultyOver(storage.service, [{ failure: exists, operation: 'put' }]);
    expect((yield* execute(service)).status).toBe('succeeded');
    expect(Option.isNone(yield* storage.peek(storageKey))).toBe(true);
  }),
);

it.effect('erases nothing when the marker cannot be written', () =>
  Effect.gen(function* unmarked() {
    const { calls, storage } = yield* stored();
    const service = yield* faultyOver(storage.service, [{ failure: networkError, operation: 'put' }]);
    expect((yield* execute(service)).status).toBe('technical_failed');
    expect(yield* calls).toEqual([`stat ${markerKey}`]);
    expect(Option.isSome(yield* storage.peek(storageKey))).toBe(true);
  }),
);

it.effect('reports each thing the provider proved, and a failed erase as a technical failure', () =>
  Effect.gen(function* outcomes() {
    const { storage } = yield* stored();
    for (const [kind, status] of [
      ['partial', 'partial'],
      ['blocked', 'blocked'],
      ['indeterminate', 'indeterminate'],
    ] as const) {
      const service: ObjectStorageService = {
        ...storage.service,
        erase: () => Effect.succeed<EraseResult>({ kind }),
      };
      expect((yield* execute(service)).status).toBe(status);
    }
    const down = yield* faultyOver(storage.service, [{ failure: networkError, operation: 'erase' }]);
    expect((yield* execute(down)).status).toBe('technical_failed');
  }),
);

it.effect('sends nothing for an asset another provider holds', () =>
  Effect.gen(function* otherProvider() {
    const { calls, storage } = yield* stored();
    expect(yield* execute(storage.service, 'another-provider')).toEqual({
      status: 'blocked',
      storageKey,
      storeNotReached: true,
    });
    expect(yield* calls).toEqual([]);
    expect(Option.isSome(yield* storage.peek(storageKey))).toBe(true);
  }),
);

const requested: RequestAssetDisposalResult = { copies: 'not_covered', mediaAssetRef, status: 'requested' };

const orchestrate = Effect.fn('DisposalExecutorTest.orchestrate')(function* orchestrate(options: {
  readonly failRecordOf?: MediaDisposalFinding['status'];
  readonly refuseRequest?: boolean;
}) {
  const { calls, storage } = yield* stored();
  const steps = yield* Ref.make<readonly string[]>([]);
  const step = (name: string) => Ref.update(steps, (all) => [...all, name]);
  const exit = yield* Effect.exit(
    disposeMediaContent({
      mediaAssetRef,
      record: (finding) =>
        step(`record ${finding.status}`).pipe(
          Effect.andThen(
            options.failRecordOf === finding.status
              ? Effect.fail(mediaUnavailable('injected'))
              : Effect.succeed({ ...requested, status: finding.status, storageProvider }),
          ),
        ),
      request: step('request').pipe(
        Effect.andThen(
          options.refuseRequest === true ? Effect.fail(mediaUnavailable('refused')) : Effect.succeed(requested),
        ),
      ),
    }).pipe(Effect.provideService(ObjectStorage, storage.service)),
  );
  return { calls: yield* calls, exit, steps: yield* Ref.get(steps) };
});

it.effect('runs the request, the admission, the erasure and the record in that order', () =>
  Effect.gen(function* ordered() {
    const { calls, exit, steps } = yield* orchestrate({});
    expect(steps).toEqual(['request', 'record requested', 'record succeeded']);
    expect(calls).toEqual([`stat ${markerKey}`, `put ${markerKey}`, `erase ${storageKey}`]);
    expect(yield* exit).toEqual({ copies: 'not_covered', mediaAssetRef, status: 'succeeded' });
  }),
);

it.effect('erases nothing unless both the request and the recorder answered the caller', () =>
  Effect.gen(function* refused() {
    const noRequest = yield* orchestrate({ refuseRequest: true });
    expect(noRequest.steps).toEqual(['request']);
    expect(noRequest.calls).toEqual([]);
    const noRecorder = yield* orchestrate({ failRecordOf: 'requested' });
    expect(noRecorder.steps).toEqual(['request', 'record requested']);
    expect(noRecorder.calls).toEqual([]);
  }),
);

it.effect('answers the failure, never an outcome, when the outcome could not be recorded', () =>
  Effect.gen(function* unrecorded() {
    const { exit } = yield* orchestrate({ failRecordOf: 'succeeded' });
    const failure = yield* Effect.flip(exit);
    expect(Schema.is(MediaUnavailable)(failure)).toBe(true);
  }),
);

it('gives every attempt and every asset its own key', () => {
  const first = disposalAttemptKey(mediaAssetRef, 'attempt-one');
  expect(first).toBe(disposalAttemptKey(mediaAssetRef, 'attempt-one'));
  expect(disposalAttemptKey(mediaAssetRef, 'attempt-two')).not.toBe(first);
  expect(first).toMatch(/^[0-9a-f]{64}$/u);
});
