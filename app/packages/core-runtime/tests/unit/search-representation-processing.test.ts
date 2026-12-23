import { sha256 } from '@noble/hashes/sha2.js';
import { Clock, DateTime, Deferred, Effect, Fiber, Option, Predicate, Result, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { Parser } from 'htmlparser2';

import { SqlError, UnknownError } from 'effect/sql/SqlError';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { AssetDownloadAuthorizationSchema } from '../../src/media/download-contract.ts';
import { TenantMediaAssetKeySchema } from '../../src/media/identity.ts';
import { ObjectStorage } from '../../src/media/object-storage.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import type { MediaVerifiableAsset } from '../../src/media/verified-read.ts';
import { makeInMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { makeTestDatabase } from '../support/database.ts';
import { REPRESENTATION_FORMATS } from '../../src/search/representations/capabilities.ts';
import { RepresentationIdentitySchema } from '../../src/search/representations/contracts.ts';
import type { RepresentationIdentity } from '../../src/search/representations/contracts.ts';
import {
  abandonRepresentationAttempt,
  beginRepresentationAttempt,
  createRepresentation,
  RepresentationAttemptLimitSchema,
} from '../../src/search/representations/lifecycle.ts';
import { makeMediaRepresentationByteReader } from '../../src/search/representations/media-byte-reader.ts';
import { processRepresentation } from '../../src/search/representations/processing.ts';
import {
  createRepresentationSource,
  observeRepresentationSource,
  representationSourceStateKey,
} from '../../src/search/representations/source.ts';
import type { RepresentationUseObservation } from '../../src/search/representations/source.ts';
import { makeInMemoryRepresentationStore } from '../../src/search/representations/store.ts';
import { makeRepresentationStoreLive } from '../../src/search/representations/store-live.ts';
import type { RepresentationProcessingStore } from '../../src/search/representations/store-live.ts';
import type {
  CoreSearchRepresentationStore,
  StoredRepresentationSource,
} from '../../src/search/representations/store.ts';
import {
  extractDeterministicText,
  RepresentationByteReadFailure,
  RepresentationHtmlTokenizer,
} from '../../src/search/representations/text-extraction.ts';
import { coreSearchStableJson } from '../../src/search/structured/contracts.ts';
import type { GovernedRepresentationByteReader } from '../../src/search/representations/text-extraction.ts';

const strict = { onExcessProperty: 'error' } as const;
const withHtml = Effect.provideService(RepresentationHtmlTokenizer, { open: (events) => new Parser(events) });
const tenantId = '00000000-0000-4000-8000-000000000001';
const resource = {
  moduleId: 'core.media',
  resourceId: '00000000-0000-4000-8000-000000000002',
  resourceType: 'core.media.asset',
  tenantId,
};
const decodeIdentity = Schema.decodeUnknownSync(RepresentationIdentitySchema, strict);
const attemptLimit = Schema.decodeUnknownSync(RepresentationAttemptLimitSchema, strict)(2);
const limits = { maxBytes: 100, maxCharacters: 100, maxElapsedMs: 1000, maxFragments: 10 };
const encode = (text: string) => new TextEncoder().encode(text);
const identityFor = (bytes: Uint8Array, format: RepresentationIdentity['format'] = 'txt', generation = 'v1') =>
  decodeIdentity({
    format,
    generation: { extractorId: `core.search.${format}`, extractorVersion: '1', projectionGeneration: generation },
    kind: 'text_extraction',
    provenance: 'machine_extraction',
    scope: { consumerId: 'search', fieldScopeRef: 'content', purposeRef: 'document-search', tenantId },
    source: {
      media: { byteSize: bytes.length, contentSha256: Hex.encode(sha256(bytes)), resourceRef: resource, revision: 1 },
      ownerBasis: [],
      resourceRef: resource,
      sourceRevision: '1',
    },
  });
const eligible = (identity: RepresentationIdentity): Extract<RepresentationUseObservation, { kind: 'eligible' }> => ({
  kind: 'eligible',
  ownerEvidenceRef: 'owner-current',
  scope: identity.scope,
  source: identity.source,
});
const sourceOf = (identity: RepresentationIdentity) => ({ basis: identity.source, scope: identity.scope });
const processingStore = (): RepresentationProcessingStore => {
  const memory = makeInMemoryRepresentationStore();
  const sources = new Map<string, StoredRepresentationSource>();
  const save = (source: StoredRepresentationSource) => sources.set(representationSourceStateKey(source), source);
  return {
    ...memory,
    beginBarrier: (identity, observation) =>
      memory.read(identity, observation, identity.generation).pipe(
        Effect.map((state) => {
          if (state.kind === 'ready') {
            return Option.some({ kind: 'unready', reason: 'already_ready' } as const);
          }
          return state.reason === 'unsupported' || state.reason === 'invalidated'
            ? Option.some({ kind: 'unready' as const, reason: state.reason })
            : Option.none();
        }),
      ),
    ensureSource: (source) => memory.ensureSource(source).pipe(Effect.tap((row) => Effect.sync(() => save(row)))),
    insertSource: (source) =>
      Effect.suspend(() =>
        sources.has(representationSourceStateKey(source))
          ? Effect.succeed(Option.none())
          : memory.ensureSource(source).pipe(
              Effect.map((row) => {
                save(row);
                return Option.some(row);
              }),
            ),
      ),
    lookupSource: (source) =>
      Effect.sync(() => Option.fromUndefinedOr(sources.get(representationSourceStateKey(source)))),
    observe: (...args) => memory.observe(...args).pipe(Effect.tap(({ source }) => Effect.sync(() => save(source)))),
    restrict: (...args) => memory.restrict(...args).pipe(Effect.tap(({ source }) => Effect.sync(() => save(source)))),
  };
};
const readerFor = (
  identity: RepresentationIdentity,
  body: Stream.Stream<Uint8Array>,
): GovernedRepresentationByteReader => ({
  read: () =>
    Effect.succeed({ kind: 'offered', offer: { body, mediaAssetRef: identity.source.media.resourceRef, revision: 1 } }),
});
const inputFor = (
  identity: RepresentationIdentity,
  store: RepresentationProcessingStore,
  reader: GovernedRepresentationByteReader | null,
) => ({
  attemptLimit,
  identity,
  limits,
  observe: () => Effect.succeed(eligible(identity)),
  reader,
  store,
});
const read = (store: CoreSearchRepresentationStore, identity: RepresentationIdentity) =>
  store.read(identity, eligible(identity), identity.generation);

const textFixtures = [
  {
    format: 'txt',
    second: { end: 12, kind: 'text_span', start: 6 },
    text: 'first\nsecond',
    values: ['first', 'second'],
  },
  {
    format: 'csv',
    second: { column: 1, kind: 'csv_cell', record: 0 },
    text: 'first,"second, quoted"',
    values: ['first', 'second, quoted'],
  },
  {
    format: 'html',
    second: { elementRef: 'element@12', end: 29, kind: 'html_text', offsetUnit: 'utf16_code_unit', start: 15 },
    text: '<p>first</p><p>second &amp; 2</p><p hidden>private</p>',
    values: ['first', 'second & 2'],
  },
] as const;

const checkTextFixture = Effect.fnUntraced(function* check({
  format,
  second,
  text,
  values,
}: (typeof textFixtures)[number]) {
  const bytes = encode(text);
  const identity = identityFor(bytes, format);
  const store = processingStore();
  expect(
    yield* processRepresentation(inputFor(identity, store, readerFor(identity, Stream.make(bytes)))).pipe(withHtml),
  ).toEqual({
    kind: 'published',
  });
  const result = yield* read(store, identity);
  expect(result.kind).toBe('ready');
  if (result.kind === 'ready') {
    expect(result.content.fragments.map((fragment) => fragment.text)).toEqual(values);
    expect(result.content.fragments[1]?.locator).toMatchObject(second);
  }
});

it.effect('publishes the text and exact loci from TXT, CSV and HTML', () =>
  Effect.forEach(textFixtures, checkTextFixture, { discard: true }),
);

it.effect('uses automatic TXT extraction without individual review only under current owner authority', () =>
  Effect.gen(function* automaticExtraction() {
    const bytes = encode('invoice 42');
    const identity = identityFor(bytes);
    const store = processingStore();
    const input = inputFor(identity, store, readerFor(identity, Stream.make(bytes)));
    expect(yield* processRepresentation(input)).toEqual({ kind: 'published' });

    const ready = yield* read(store, identity);
    expect(ready.kind).toBe('ready');
    if (ready.kind === 'ready') {
      expect(ready.identity).toEqual(identity);
      expect(ready.identity.provenance).toBe('machine_extraction');
      expect(ready.content.fragments.map(({ text }) => text)).toEqual(['invoice 42']);
    }

    const changed = { ...eligible(identity), ownerEvidenceRef: 'owner-replaced' };
    expect(yield* store.read(identity, changed, identity.generation)).toEqual({
      kind: 'unready',
      reason: 'authority_changed',
    });
    expect(yield* store.read(identity, { kind: 'denied' }, identity.generation)).toEqual({
      kind: 'unready',
      reason: 'authority_denied',
    });
  }),
);

it.effect('skips a ready TXT replay but processes a new projection generation', () =>
  Effect.gen(function* readyReplay() {
    const bytes = encode('document');
    const identity = identityFor(bytes);
    const memory = processingStore();
    let publications = 0;
    const store: RepresentationProcessingStore = {
      ...memory,
      publish: (...args) => {
        publications += 1;
        return memory.publish(...args);
      },
    };
    let reads = 0;
    const reader = readerFor(identity, Stream.make(bytes));
    const counted: GovernedRepresentationByteReader = {
      read: (...args) => {
        reads += 1;
        return reader.read(...args);
      },
    };
    const input = inputFor(identity, store, counted);
    expect(yield* processRepresentation(input)).toEqual({ kind: 'published' });
    const ready = yield* read(store, identity);
    expect(ready).toMatchObject({ content: { fragments: [{ text: 'document' }] }, identity, kind: 'ready' });
    const snapshot = coreSearchStableJson(ready);
    expect({ publications, reads }).toEqual({ publications: 1, reads: 1 });

    expect(yield* processRepresentation(input)).toEqual({ kind: 'unready', reason: 'already_ready' });
    expect({ publications, reads }).toEqual({ publications: 1, reads: 1 });
    expect(coreSearchStableJson(yield* read(store, identity))).toBe(snapshot);

    const next = identityFor(bytes, 'txt', 'v2');
    expect(yield* processRepresentation(inputFor(next, store, counted))).toEqual({ kind: 'published' });
    expect({ publications, reads }).toEqual({ publications: 2, reads: 2 });
    expect(yield* read(store, next)).toMatchObject({
      content: { fragments: [{ text: 'document' }] },
      identity: next,
      kind: 'ready',
    });
  }),
);

it.effect('marks all eight other formats unsupported without opening bytes', () => {
  const formats = REPRESENTATION_FORMATS.filter((format) => !textFixtures.some((fixture) => fixture.format === format));
  expect(formats).toHaveLength(8);
  return Effect.forEach(
    formats,
    Effect.fnUntraced(function* unsupported(format) {
      const identity = identityFor(encode('document'), format);
      const store = processingStore();
      const reader = { read: () => Effect.die('unsupported format must not open bytes') };
      const unready = { kind: 'unready', reason: 'unsupported' };
      expect(yield* processRepresentation(inputFor(identity, store, reader))).toEqual(unready);
      expect(yield* read(store, identity)).toEqual(unready);
    }),
    { discard: true },
  );
});

it.effect('abandons changed bytes instead of publishing them', () =>
  Effect.gen(function* changed() {
    const identity = identityFor(encode('good'));
    const store = processingStore();
    const input = inputFor(identity, store, readerFor(identity, Stream.make(encode('evil'))));
    expect(yield* processRepresentation(input)).toEqual({ kind: 'abandoned', reason: 'integrity_failed' });
    expect(yield* read(store, identity)).toEqual({ kind: 'unready', reason: 'failed' });
    expect(yield* store.processingAttempt(identity)).toBeUndefined();
  }),
);

it.effect('abandons an in-flight attempt upon restriction and suppresses a new generation too', () =>
  Effect.gen(function* restricted() {
    const bytes = encode('restricted text');
    const identity = identityFor(bytes);
    const store = processingStore();
    const source = sourceOf(identity);
    const body = Stream.fromEffect(
      Effect.gen(function* restrictDuringRead() {
        const { fence } = yield* store.ensureSource(source);
        yield* store.restrict(source, fence, {
          decisionRef: 'owner-restriction',
          measure: 'RESTRICT',
          resourceRef: identity.source.resourceRef,
          scope: identity.scope,
        });
        return bytes;
      }),
    );
    const input = inputFor(identity, store, readerFor(identity, body.pipe(Stream.orDie)));
    expect(yield* processRepresentation(input)).toEqual({ kind: 'rejected', reason: 'source_restricted' });
    expect(yield* store.processingAttempt(identity)).toBeUndefined();
    expect(yield* read(store, identity)).toEqual({ kind: 'unready', reason: 'source_restricted' });
    expect(
      yield* processRepresentation({
        ...input,
        identity: identityFor(bytes, 'txt', 'v2'),
        reader: {
          read: () => Effect.die('restriction must prevent a new generation from reading bytes'),
        },
      }),
    ).toMatchObject({ kind: 'unready' });
  }),
);

it.effect('after an outage only a distinct generation can become ready through a new byte read', () =>
  Effect.gen(function* rebuild() {
    const bytes = encode('rebuild');
    const identity = identityFor(bytes);
    const store = processingStore();
    const input = inputFor(identity, store, readerFor(identity, Stream.make(bytes)));
    expect(yield* processRepresentation(input)).toEqual({ kind: 'published' });
    expect(
      yield* processRepresentation({ ...input, observe: () => Effect.succeed({ kind: 'unavailable' }) }),
    ).toMatchObject({ kind: 'unready' });
    expect(yield* processRepresentation(input)).toEqual({ kind: 'unready', reason: 'already_ready' });
    expect(yield* read(store, identity)).toEqual({ kind: 'unready', reason: 'source_fence_changed' });
    const next = identityFor(bytes, 'txt', 'v2');
    const readStarted = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<Uint8Array>();
    const reader = readerFor(
      next,
      Stream.fromEffect(Deferred.succeed(readStarted, true).pipe(Effect.andThen(Deferred.await(release)))),
    );
    const fiber = yield* Effect.forkChild(processRepresentation({ ...input, identity: next, reader }));
    yield* Deferred.await(readStarted);
    expect(yield* read(store, next)).toEqual({ kind: 'unready', reason: 'processing' });
    yield* Deferred.succeed(release, bytes);
    expect(yield* Fiber.join(fiber)).toEqual({ kind: 'published' });
    expect(yield* read(store, next)).toMatchObject({ kind: 'ready' });
  }),
);

it.effect('does not publish beyond byte, character, or fragment budgets', () =>
  Effect.forEach(
    [
      { patch: { maxBytes: 1 }, reason: 'byte_limit' },
      { patch: { maxCharacters: 1 }, reason: 'character_limit' },
      { patch: { maxFragments: 1 }, reason: 'fragment_limit' },
    ],
    Effect.fnUntraced(function* bounded({ patch, reason }) {
      const bytes = encode('line 1\nline 2');
      const identity = identityFor(bytes);
      const store = processingStore();
      const input = inputFor(identity, store, readerFor(identity, Stream.make(bytes)));
      expect(yield* processRepresentation({ ...input, limits: { ...limits, ...patch } })).toEqual({
        kind: 'settled',
        reason,
      });
      expect(yield* read(store, identity)).toEqual({ kind: 'unready', reason: 'failed' });
    }),
    { discard: true },
  ),
);

it.effect('never publishes a partial HTML result when a later text node exceeds the fragment budget', () =>
  Effect.gen(function* boundedHtml() {
    const bytes = encode('<p>a&amp;b</p><p>later</p>');
    const identity = identityFor(bytes, 'html');
    const store = processingStore();
    const input = inputFor(identity, store, readerFor(identity, Stream.make(bytes)));
    expect(yield* processRepresentation({ ...input, limits: { ...limits, maxFragments: 1 } }).pipe(withHtml)).toEqual({
      kind: 'settled',
      reason: 'fragment_limit',
    });
    expect(yield* read(store, identity)).toEqual({ kind: 'unready', reason: 'failed' });
  }),
);

it.effect('settles an unanswered byte stream at the extraction deadline', () =>
  Effect.gen(function* deadline() {
    const identity = identityFor(encode('document'));
    const store = processingStore();
    const started = yield* Deferred.make<boolean>();
    const reader = readerFor(
      identity,
      Stream.fromEffect(Deferred.succeed(started, true).pipe(Effect.andThen(Effect.never))),
    );
    const fiber = yield* Effect.forkChild(processRepresentation(inputFor(identity, store, reader)));
    yield* Deferred.await(started);
    yield* TestClock.adjust(limits.maxElapsedMs);
    expect(yield* Fiber.join(fiber)).toEqual({ kind: 'settled', reason: 'read_deadline' });
    expect(yield* store.processingAttempt(identity)).toBeUndefined();
  }),
);

it.effect('does not extend the owner response deadline when wall time moves backward', () =>
  Effect.gen(function* wallRollback() {
    const bytes = encode('document');
    const identity = identityFor(bytes);
    const store = processingStore();
    const reading = yield* Deferred.make<boolean>();
    const bytesReady = yield* Deferred.make<Uint8Array>();
    const observing = yield* Deferred.make<boolean>();
    const reader = readerFor(
      identity,
      Stream.fromEffect(Deferred.succeed(reading, true).pipe(Effect.andThen(Deferred.await(bytesReady)))),
    );
    let decisions = 0;
    const fiber = yield* Effect.forkChild(
      processRepresentation({
        ...inputFor(identity, store, reader),
        observe: () =>
          Effect.suspend(() => {
            decisions += 1;
            return decisions === 1
              ? Effect.succeed(eligible(identity))
              : Deferred.succeed(observing, true).pipe(
                  Effect.andThen(Effect.sleep(500)),
                  Effect.as(eligible(identity)),
                );
          }),
      }),
    );
    yield* Deferred.await(reading);
    yield* TestClock.adjust(900);
    const monotonic = yield* Clock.monotonicTimeNanos;
    yield* TestClock.setTime((yield* Clock.currentTimeMillis) - 600);
    expect(yield* Clock.monotonicTimeNanos).toBe(monotonic);
    yield* Deferred.succeed(bytesReady, bytes);
    yield* Deferred.await(observing);
    yield* TestClock.adjust(500);
    expect(yield* Fiber.join(fiber)).toEqual({ kind: 'abandoned', reason: 'authority_unready' });
    expect(yield* store.processingAttempt(identity)).toBeUndefined();
    expect(yield* read(store, identity)).toEqual({ kind: 'unready', reason: 'failed' });
  }),
);

it.effect('only the exact eligible owner basis can initialize an absent source', () =>
  Effect.gen(function* firstJob() {
    const bytes = encode('good');
    const right = identityFor(bytes);
    const wrong = identityFor(encode('evil'));
    const store = processingStore();
    const noRead = { read: () => Effect.die('unapproved bytes') };
    const input = inputFor(wrong, store, noRead);
    expect(yield* processRepresentation({ ...input, observe: () => Effect.succeed({ kind: 'denied' }) })).toEqual({
      kind: 'unready',
      reason: 'authority_unready',
    });
    expect(yield* store.lookupSource(sourceOf(right))).toEqual(Option.none());
    expect(yield* processRepresentation({ ...input, observe: () => Effect.succeed(eligible(right)) })).toEqual({
      kind: 'unready',
      reason: 'source_changed',
    });
    expect(yield* store.lookupSource(sourceOf(right))).toEqual(Option.none());
    expect(yield* processRepresentation(inputFor(right, store, readerFor(right, Stream.make(bytes))))).toEqual({
      kind: 'published',
    });
  }),
);

it.effect('does not reapply stale owner eligibility at a newer fence', () =>
  Effect.gen(function* staleObservation() {
    const identity = identityFor(encode('document'));
    const key = sourceOf(identity);
    const store = processingStore();
    const initial = yield* store.ensureSource(key);
    const entered = yield* Deferred.make<boolean>();
    const response = yield* Deferred.make<RepresentationUseObservation>();
    const input = inputFor(identity, store, { read: () => Effect.die('stale authority must not open bytes') });
    const fiber = yield* Effect.forkChild(
      processRepresentation({
        ...input,
        observe: () => Deferred.succeed(entered, true).pipe(Effect.andThen(Deferred.await(response))),
      }),
    );
    yield* Deferred.await(entered);
    const admitted = yield* store.observe(key, initial.fence, eligible(identity));
    const outage = yield* store.observe(key, admitted.source.fence, { kind: 'unavailable' });
    yield* Deferred.succeed(response, eligible(identity));
    expect(yield* Fiber.join(fiber)).toEqual({ kind: 'unready', reason: 'conflict' });
    expect(yield* store.lookupSource(key)).toEqual(Option.some(outage.source));
  }),
);

const authority = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-000000000004',
    authContextRef: 'session',
    authMethod: 'session',
    principalId: '00000000-0000-4000-8000-000000000003',
    tenantId,
  }),
  correlationId: 'representation-test',
};
const storeScope = { authority, enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT };
const scopedRow = [{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenantId }];

it.effect('reserves only the remaining elapsed budget for the final owner response', () =>
  Effect.forEach(
    [false, true],
    Effect.fnUntraced(function* finalDeadline(outage) {
      const bytes = encode('document');
      const identity = identityFor(bytes);
      const initial = createRepresentationSource(identity.scope, identity.source);
      const current = observeRepresentationSource(initial, initial.fence, eligible(identity)).source;
      const unavailable = observeRepresentationSource(current, current.fence, { kind: 'unavailable' }).source;
      let source = coreSearchStableJson(current);
      let representation = coreSearchStableJson(createRepresentation(identity, attemptLimit));
      let moveFenceOnWrite = false;
      const executor = yield* makeTestDatabase((statement, params) => {
        if (statement.includes('as tenant_id')) {
          return Effect.succeed(scopedRow);
        }
        if (statement.includes('with locked_source')) {
          if (moveFenceOnWrite) {
            moveFenceOnWrite = false;
            source = coreSearchStableJson(unavailable);
            return Effect.succeed([]);
          }
          representation = String(params[5]);
          return Effect.succeed([{ identity_key: 'persisted' }]);
        }
        if (statement.includes('select r.snapshot')) {
          return Effect.succeed([{ representation, source }]);
        }
        if (statement.includes('select snapshot as source')) {
          return Effect.succeed([{ source }]);
        }
        if (statement.includes('update core.search_representation_sources')) {
          source = String(params[2]);
          return Effect.succeed([{ source_key: 'persisted' }]);
        }
        return Effect.succeed([]);
      });
      const store = makeRepresentationStoreLive({ executor }, storeScope);
      const reading = yield* Deferred.make<boolean>();
      const bytesReady = yield* Deferred.make<Uint8Array>();
      const observing = yield* Deferred.make<boolean>();
      const response = yield* Deferred.make<RepresentationUseObservation>();
      const reader = readerFor(
        identity,
        Stream.fromEffect(Deferred.succeed(reading, true).pipe(Effect.andThen(Deferred.await(bytesReady)))),
      );
      let decisions = 0;
      const fiber = yield* Effect.forkChild(
        processRepresentation({
          ...inputFor(identity, store, reader),
          observe: () =>
            Effect.suspend(() => {
              decisions += 1;
              return decisions === 1
                ? Effect.succeed(eligible(identity))
                : Deferred.succeed(observing, true).pipe(Effect.andThen(Deferred.await(response)));
            }),
        }),
      );
      yield* Deferred.await(reading);
      yield* TestClock.adjust(700);
      yield* Deferred.succeed(bytesReady, bytes);
      yield* Deferred.await(observing);
      moveFenceOnWrite = outage;
      yield* TestClock.adjust(300);
      expect(yield* Fiber.join(fiber)).toEqual({ kind: 'abandoned', reason: 'authority_unready' });
      expect(yield* store.processingAttempt(identity)).toBeUndefined();
      if (outage) {
        const regrant = inputFor(identity, store, null);
        expect(yield* processRepresentation(regrant)).toEqual({ kind: 'unready', reason: 'invalidated' });
        expect(yield* processRepresentation({ ...regrant, reader: readerFor(identity, Stream.make(bytes)) })).toEqual({
          kind: 'unready',
          reason: 'invalidated',
        });
      }
      expect(yield* read(store, identity)).toEqual({ kind: 'unready', reason: outage ? 'invalidated' : 'failed' });
    }),
    { discard: true },
  ),
);

it.effect('preserves the only HTML attempt until the host supplies a tokenizer', () =>
  Effect.gen(function* missingHtmlTokenizer() {
    const bytes = encode('<p>visible &amp; public</p><p hidden>private</p>');
    const identity = identityFor(bytes, 'html');
    const memory = processingStore();
    let publications = 0;
    const store: RepresentationProcessingStore = {
      ...memory,
      publish: (...args) => {
        publications += 1;
        return memory.publish(...args);
      },
    };
    const reader = readerFor(identity, Stream.make(bytes));
    let reads = 0;
    const input = {
      ...inputFor(identity, store, {
        read: (...args) => {
          reads += 1;
          return reader.read(...args);
        },
      }),
      attemptLimit: yield* Schema.decodeUnknownEffect(RepresentationAttemptLimitSchema)(1),
    };
    expect(yield* processRepresentation({ ...input, observe: () => Effect.succeed({ kind: 'denied' }) })).toEqual({
      kind: 'unready',
      reason: 'authority_unready',
    });
    const missing = { kind: 'unready', reason: 'adapter_missing' };
    expect(yield* processRepresentation(input)).toEqual(missing);
    expect(yield* processRepresentation(input)).toEqual(missing);
    expect({ publications, reads }).toEqual({ publications: 0, reads: 0 });

    expect(yield* processRepresentation(input).pipe(withHtml)).toEqual({ kind: 'published' });
    expect(yield* read(store, identity)).toMatchObject({
      content: { fragments: [{ text: 'visible & public' }] },
      identity,
      kind: 'ready',
    });
    expect(yield* processRepresentation(input)).toEqual({ kind: 'unready', reason: 'already_ready' });
    expect({ publications, reads }).toEqual({ publications: 1, reads: 1 });
  }),
);

it.effect('does not charge attempts without a reader, but still classifies unsupported formats', () =>
  Effect.gen(function* noReader() {
    const bytes = encode('document');
    const identity = identityFor(bytes);
    const store = processingStore();
    const input = {
      ...inputFor(identity, store, null),
      attemptLimit: yield* Schema.decodeUnknownEffect(RepresentationAttemptLimitSchema)(1),
    };
    const unavailable = { kind: 'unready', reason: 'governed_byte_read_unavailable' };
    expect(yield* processRepresentation(input)).toEqual(unavailable);
    expect(yield* processRepresentation(input)).toEqual(unavailable);
    expect(yield* processRepresentation({ ...input, reader: readerFor(identity, Stream.make(bytes)) })).toEqual({
      kind: 'published',
    });
    const unsupported = identityFor(bytes, 'pdf');
    expect(yield* processRepresentation(inputFor(unsupported, store, null))).toEqual({
      kind: 'unready',
      reason: 'unsupported',
    });
  }),
);

it.effect('terminally invalidates an attempt whether it or a concurrent worker records the outage', () =>
  Effect.forEach(
    [false, true],
    Effect.fnUntraced(function* outage(concurrent) {
      const bytes = encode('document');
      const identity = identityFor(bytes);
      const key = sourceOf(identity);
      const store = processingStore();
      const input = inputFor(identity, store, readerFor(identity, Stream.make(bytes)));
      const observation = { kind: 'unavailable' } as const;
      let decisions = 0;
      const observe = Effect.fnUntraced(function* observe() {
        decisions += 1;
        if (decisions === 1) {
          return eligible(identity);
        }
        if (concurrent) {
          const row = yield* store.lookupSource(key).pipe(Effect.orDie);
          if (Option.isNone(row)) {
            return yield* Effect.die('attempt has no source');
          }
          yield* store.observe(key, row.value.fence, observation).pipe(Effect.orDie);
        }
        return observation;
      });
      expect(yield* processRepresentation({ ...input, observe })).toEqual({
        kind: 'rejected',
        reason: 'source_unavailable',
      });
      expect(yield* store.processingAttempt(identity)).toBeUndefined();
      expect(yield* processRepresentation({ ...input, reader: null })).toEqual({
        kind: 'unready',
        reason: 'invalidated',
      });
      expect(yield* processRepresentation(input)).toEqual({ kind: 'unready', reason: 'invalidated' });
      expect(yield* read(store, identity)).toEqual({ kind: 'unready', reason: 'invalidated' });
      const next = identityFor(bytes, 'txt', 'v2');
      let opened = 0;
      const body = Stream.fromEffect(
        Effect.sync(() => {
          opened += 1;
          return bytes;
        }),
      );
      expect(yield* processRepresentation(inputFor(next, store, readerFor(next, body)))).toEqual({ kind: 'published' });
      expect(opened).toBe(1);
    }),
    { discard: true },
  ),
);

const storageKey = deriveMediaStorageKey(
  Schema.decodeUnknownSync(TenantMediaAssetKeySchema)({
    mediaAssetId: resource.resourceId,
    tenantId,
  }),
);
const mediaFixture = (identity: RepresentationIdentity): MediaVerifiableAsset => ({
  byteSize: BigInt(identity.source.media.byteSize),
  contentDisposalRequestedAt: null,
  contentSha256: identity.source.media.contentSha256,
  processingStatus: 'ready',
  sealedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
  storageKey,
  storageObjectVersionRef: null,
  storageProvider: 'in-memory-test-double',
});
const authorization = (identity: RepresentationIdentity) => ({
  byteSize: identity.source.media.byteSize,
  contentSha256: identity.source.media.contentSha256,
  displayFilename: 'document.txt',
  mediaAssetRef: identity.source.media.resourceRef,
  mimeType: 'text/plain',
});
const byteRequest = (identity: RepresentationIdentity) => ({
  maxBytes: limits.maxBytes,
  scope: identity.scope,
  source: identity.source,
});

it.effect('opens only after each transfer receives fresh download authority for the exact owner basis', () =>
  Effect.gen(function* governedRead() {
    const bytes = encode('good');
    const identity = identityFor(bytes);
    const storage = yield* makeInMemoryObjectStorage();
    yield* storage.service.put({ body: Stream.make(bytes), contentType: 'text/plain', key: storageKey });
    let decisions = 0;
    let opens = 0;
    let allowed = true;
    const reader = makeMediaRepresentationByteReader({
      approval: eligible(identity),
      runDownloadRead: Effect.fnUntraced(function* download({ mediaAssetRef }, channel) {
        expect(mediaAssetRef).toEqual(identity.source.media.resourceRef);
        decisions += 1;
        if (!allowed) {
          return yield* new RepresentationByteReadFailure({ reason: 'denied' });
        }
        yield* channel.offer(mediaFixture(identity));
        return authorization(identity);
      }),
      scope: authority,
    });
    const service = {
      ...storage.service,
      get: (key: typeof storageKey) =>
        Effect.suspend(() => {
          opens += 1;
          return storage.service.get(key);
        }),
    };
    const request = byteRequest(identity);
    const transfer = (input: typeof request) => reader.read(input).pipe(Effect.provideService(ObjectStorage, service));
    const offered = yield* transfer(request);
    expect(offered.kind).toBe('offered');
    if (offered.kind === 'offered') {
      yield* Stream.runDrain(offered.offer.body);
    }
    allowed = false;
    expect(yield* transfer(request).pipe(Effect.flip)).toMatchObject({ reason: 'denied' });
    expect(decisions).toBe(2);
    yield* Effect.forEach(
      [
        { ...request, scope: { ...identity.scope, purposeRef: 'other-purpose' } },
        { ...request, scope: { ...identity.scope, legalEntityId: resource.resourceId } },
        byteRequest(identityFor(encode('evil'))),
      ],
      Effect.fnUntraced(function* mismatched(candidate) {
        const decoded = decodeIdentity({ ...identity, scope: candidate.scope, source: candidate.source });
        expect(yield* transfer(byteRequest(decoded)).pipe(Effect.flip)).toMatchObject({ reason: 'denied' });
      }),
      { discard: true },
    );
    expect(decisions).toBe(2);
    expect(opens).toBe(1);
  }),
);

it.effect('distinguishes unverified refusals from a complete stable wrong-digest read', () =>
  Effect.forEach(
    [
      { kind: 'not_ready', opens: 0, reason: 'unavailable' },
      { kind: 'late_refusal', opens: 0, reason: 'unavailable' },
      { kind: 'authorization_ref', opens: 0, reason: 'unavailable' },
      { kind: 'authorization_size', opens: 0, reason: 'unavailable' },
      { kind: 'authorization_digest', opens: 0, reason: 'unavailable' },
      { kind: 'offer_key', opens: 0, reason: 'unavailable' },
      { kind: 'offer_size', opens: 0, reason: 'unavailable' },
      { kind: 'offer_digest', opens: 0, reason: 'unavailable' },
      { kind: 'provider_size', opens: 1, reason: 'unavailable' },
      { kind: 'missing', opens: 1, reason: 'unavailable' },
      { kind: 'verified_digest', opens: 1, reason: 'integrity_failed' },
    ],
    Effect.fnUntraced(function* mediaFailure(test) {
      const bytes = encode('good');
      const evil = encode('evil');
      const identity = identityFor(bytes);
      const digest = Hex.encode(sha256(evil));
      const storage = yield* makeInMemoryObjectStorage();
      if (test.kind !== 'missing') {
        const body = test.kind === 'provider_size' ? encode('too long') : evil;
        yield* storage.service.put({ body: Stream.make(body), contentType: 'text/plain', key: storageKey });
      }
      let opens = 0;
      const reader = makeMediaRepresentationByteReader({
        approval: eligible(identity),
        runDownloadRead: Effect.fnUntraced(function* download(_input, channel) {
          if (test.kind === 'not_ready') {
            return yield* new RepresentationByteReadFailure({ reason: 'unavailable' });
          }
          const asset = mediaFixture(identity);
          const result = authorization(identity);
          yield* channel.offer({
            ...asset,
            byteSize: test.kind === 'offer_size' ? asset.byteSize + 1n : asset.byteSize,
            contentSha256: test.kind === 'offer_digest' ? digest : asset.contentSha256,
            storageKey:
              test.kind === 'offer_key'
                ? deriveMediaStorageKey({ mediaAssetId: authority.principalId, tenantId })
                : asset.storageKey,
          });
          if (test.kind === 'late_refusal') {
            return yield* new RepresentationByteReadFailure({ reason: 'unavailable' });
          }
          return yield* Schema.decodeUnknownEffect(AssetDownloadAuthorizationSchema)({
            ...result,
            byteSize: test.kind === 'authorization_size' ? result.byteSize + 1 : result.byteSize,
            contentSha256: test.kind === 'authorization_digest' ? digest : result.contentSha256,
            mediaAssetRef:
              test.kind === 'authorization_ref'
                ? { ...result.mediaAssetRef, resourceId: authority.principalId }
                : result.mediaAssetRef,
          }).pipe(Effect.orDie);
        }),
        scope: authority,
      });
      const failure = yield* reader.read(byteRequest(identity)).pipe(
        Effect.provideService(ObjectStorage, {
          ...storage.service,
          get: (key) =>
            Effect.suspend(() => {
              opens += 1;
              return storage.service.get(key);
            }),
        }),
        Effect.flatMap((result) =>
          result.kind === 'offered' ? Stream.runDrain(result.offer.body) : Effect.die('expected a typed failure'),
        ),
        Effect.flip,
      );
      expect(failure.reason).toBe(test.reason);
      expect(opens).toBe(test.opens);
    }),
    { discard: true },
  ),
);

const requireStarted = (result: ReturnType<typeof beginRepresentationAttempt>) =>
  result.kind === 'started' ? Effect.succeed(result) : Effect.die('expected a runnable fixture');

it.effect('bounds SQL and stored-snapshot failures without retaining document diagnostics', () =>
  Effect.forEach(
    ['query', 'snapshot'],
    Effect.fnUntraced(function* boundedFailure(kind) {
      const sentinel = 'synthetic-private-document';
      const bytes = encode(sentinel);
      const identity = identityFor(bytes);
      const initial = createRepresentationSource(identity.scope, identity.source);
      const observation = eligible(identity);
      const { source } = observeRepresentationSource(initial, initial.fence, observation);
      const started = yield* requireStarted(
        beginRepresentationAttempt(createRepresentation(identity, attemptLimit), source, observation),
      );
      const outcome = yield* extractDeterministicText({
        identity,
        limits,
        observation,
        reader: readerFor(identity, Stream.make(bytes)),
        source,
      });
      expect(outcome.kind).toBe('extracted');
      const executor = yield* makeTestDatabase((statement, params) => {
        if (statement.includes('as tenant_id')) {
          return Effect.succeed(scopedRow);
        }
        if (statement.includes('select r.snapshot')) {
          return Effect.succeed([
            {
              representation: coreSearchStableJson(kind === 'snapshot' ? { invalid: sentinel } : started.state),
              source: coreSearchStableJson(source),
            },
          ]);
        }
        if (statement.includes('with locked_source')) {
          expect(params.some((param) => Predicate.isString(param) && param.includes(sentinel))).toBe(true);
          return Effect.fail(new SqlError({ reason: new UnknownError({ cause: 'synthetic driver refusal' }) }));
        }
        return Effect.succeed([]);
      });
      const result = yield* makeRepresentationStoreLive({ executor }, storeScope)
        .publish(identity, started.attempt, observation, outcome)
        .pipe(Effect.result);
      if (Result.isFailure(result)) {
        expect(result.failure.reason).toBe('storage_unavailable');
        expect(Object.getOwnPropertyNames(result.failure).toSorted()).toEqual(['_tag', 'reason', 'stack']);
        expect(result.failure.stack).not.toContain(sentinel);
      }
      expect(Result.isSuccess(result)).toBe(false);
    }),
    { discard: true },
  ),
);

it.effect('classifies a lost live begin CAS and retries only a runnable winner at the same fence', () =>
  Effect.forEach(
    ['processing', 'fence_moved', 'abandoned'] as const,
    Effect.fnUntraced(function* beginContention(winner) {
      const fenceMoved = winner === 'fence_moved';
      const identity = identityFor(encode('document'));
      const initial = createRepresentationSource(identity.scope, identity.source);
      const observation = eligible(identity);
      const { source } = observeRepresentationSource(initial, initial.fence, observation);
      const pending = createRepresentation(identity, attemptLimit);
      const started = yield* requireStarted(beginRepresentationAttempt(pending, source, observation));
      const nextSource = observeRepresentationSource(source, source.fence, { kind: 'unavailable' }).source;
      let writes = 0;
      let snapshot = coreSearchStableJson(pending);
      const executor = yield* makeTestDatabase((statement, params) => {
        if (statement.includes('as tenant_id')) {
          return Effect.succeed(scopedRow);
        }
        if (statement.includes('with locked_source')) {
          writes += 1;
          if (writes === 2) {
            snapshot = String(params[5]);
            return Effect.succeed([{ identity_key: 'persisted' }]);
          }
          if (fenceMoved) {
            return Effect.succeed([]);
          }
          snapshot = coreSearchStableJson(
            winner === 'abandoned' ? abandonRepresentationAttempt(started.state, started.attempt) : started.state,
          );
          return Effect.succeed([]);
        }
        if (statement.includes('select r.snapshot')) {
          return Effect.succeed([
            {
              representation: snapshot,
              source: coreSearchStableJson(writes !== 0 && fenceMoved ? nextSource : source),
            },
          ]);
        }
        return Effect.succeed([]);
      });
      const store = makeRepresentationStoreLive({ executor }, storeScope);
      const actual = yield* store.begin(identity, observation, source.fence);
      if (winner === 'abandoned') {
        expect(actual).toEqual({ attempt: { ...started.attempt, attemptNumber: 2 }, kind: 'started' });
        expect(writes).toBe(2);
        expect(yield* store.processingAttempt(identity)).toEqual({ ...started.attempt, attemptNumber: 2 });
      } else {
        expect(actual).toEqual({ kind: 'unready', reason: fenceMoved ? 'source_changed' : 'already_processing' });
        expect(writes).toBe(1);
        expect(yield* store.processingAttempt(identity)).toEqual(fenceMoved ? undefined : started.attempt);
      }
    }),
    { discard: true },
  ),
);

it.effect('observes again after losing the race to initialize the source', () =>
  Effect.gen(function* creationRace() {
    const identity = identityFor(encode('document'));
    const key = sourceOf(identity);
    const store = processingStore();
    const entered = yield* Deferred.make<boolean>();
    const first = yield* Deferred.make<RepresentationUseObservation>();
    let decisions = 0;
    const input = inputFor(identity, store, { read: () => Effect.die('lost creation race must not open bytes') });
    const fiber = yield* Effect.forkChild(
      processRepresentation({
        ...input,
        observe: () =>
          Effect.suspend(() => {
            decisions += 1;
            return decisions === 1
              ? Deferred.succeed(entered, true).pipe(Effect.andThen(Deferred.await(first)))
              : Effect.succeed({ kind: 'denied' });
          }),
      }),
    );
    yield* Deferred.await(entered);
    const winner = yield* store.ensureSource(key);
    yield* store.observe(key, winner.fence, eligible(identity));
    yield* Deferred.succeed(first, eligible(identity));
    expect(yield* Fiber.join(fiber)).toEqual({ kind: 'unready', reason: 'authority_unready' });
    expect(decisions).toBe(2);
    const current = yield* store.lookupSource(key);
    expect(Option.getOrUndefined(current)?.admission.kind).toBe('invalidated');
  }),
);

it.effect('stops after one write when a failed compare-and-set leaves the snapshots unchanged', () =>
  Effect.forEach(
    ['begin', 'publish', 'abandon'] as const,
    Effect.fnUntraced(function* unchangedCas(operation) {
      const bytes = encode('document');
      const identity = identityFor(bytes);
      const initial = createRepresentationSource(identity.scope, identity.source);
      const observation = eligible(identity);
      const { source } = observeRepresentationSource(initial, initial.fence, observation);
      const pending = createRepresentation(identity, attemptLimit);
      const started = yield* requireStarted(beginRepresentationAttempt(pending, source, observation));
      const outcome = yield* extractDeterministicText({
        identity,
        limits,
        observation,
        reader: readerFor(identity, Stream.make(bytes)),
        source,
      });
      let writes = 0;
      const executor = yield* makeTestDatabase((statement) => {
        if (statement.includes('as tenant_id')) {
          return Effect.succeed(scopedRow);
        }
        if (statement.includes('select r.snapshot')) {
          return Effect.succeed([
            {
              representation: coreSearchStableJson(operation === 'begin' ? pending : started.state),
              source: coreSearchStableJson(source),
            },
          ]);
        }
        if (statement.includes('with locked_source')) {
          writes += 1;
          expect(writes).toBe(1);
        }
        return Effect.succeed([]);
      });
      const store = makeRepresentationStoreLive({ executor }, storeScope);
      const commands = {
        abandon: Effect.asVoid(store.abandon(identity, started.attempt)),
        begin: Effect.asVoid(store.begin(identity, observation, source.fence)),
        publish: Effect.asVoid(store.publish(identity, started.attempt, observation, outcome)),
      };
      const result = yield* Effect.result(commands[operation]);
      expect(Result.isFailure(result) && result.failure.reason).toBe('storage_unavailable');
      expect(writes).toBe(1);
    }),
    { discard: true },
  ),
);

it.effect('does not insert a source when a live scoped lookup finds no row', () =>
  Effect.gen(function* missingSourceLookup() {
    const statements: string[] = [];
    const executor = yield* makeTestDatabase((statement) => {
      statements.push(statement);
      return Effect.succeed(statement.includes('as tenant_id') ? scopedRow : []);
    });
    const store = makeRepresentationStoreLive({ executor }, storeScope);
    expect(yield* store.lookupSource(sourceOf(identityFor(encode('document'))))).toEqual(Option.none());
    expect(statements.some((statement) => /\binsert\b/iu.test(statement))).toBe(false);
  }),
);
