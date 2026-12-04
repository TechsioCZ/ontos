import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Effect, Option, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { RepresentationIdentitySchema, representationIdentityKey } from '../../src/search/representations/contracts.ts';
import type { RepresentationIdentity } from '../../src/search/representations/contracts.ts';
import {
  RepresentationAttemptLimitSchema,
  beginRepresentationAttempt,
  createRepresentation,
  publishRepresentation,
} from '../../src/search/representations/lifecycle.ts';
import type { RepresentationState } from '../../src/search/representations/lifecycle.ts';
import { representationSourceStateKey } from '../../src/search/representations/source.ts';
import type {
  RepresentationRestriction,
  RepresentationUseObservation,
} from '../../src/search/representations/source.ts';
import { representationStoreStatements } from '../../src/search/representations/store-sql.ts';
import {
  makeInMemoryRepresentationStore,
  toStoredRepresentationSource,
} from '../../src/search/representations/store.ts';
import { coreSearchStableJson } from '../../src/search/structured/contracts.ts';
import {
  RepresentationExtractionLimitsSchema,
  extractDeterministicText,
} from '../../src/search/representations/text-extraction.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const mediaAssetId = '00000000-0000-4000-8000-000000000002';
const encode = (text: string) => new TextEncoder().encode(text);
const decodeIdentity = Schema.decodeUnknownSync(RepresentationIdentitySchema, { onExcessProperty: 'error' });
const attemptLimit = Schema.decodeUnknownSync(RepresentationAttemptLimitSchema)(2);
const identityFor = (
  bytes: Uint8Array,
  format: RepresentationIdentity['format'] = 'txt',
  assetId = mediaAssetId,
): RepresentationIdentity =>
  decodeIdentity({
    format,
    generation: {
      extractorId: format === 'csv' ? 'core.search.csv' : 'core.search.txt',
      extractorVersion: '1',
      projectionGeneration: 'text-v1',
    },
    kind: 'text_extraction',
    provenance: 'machine_extraction',
    scope: {
      consumerId: 'ontos-search',
      fieldScopeRef: 'owner.fields.document-content.v1',
      purposeRef: 'approved-document-search',
      tenantId,
    },
    source: {
      media: {
        byteSize: bytes.byteLength,
        contentSha256: Hex.encode(sha256(bytes)),
        resourceRef: { moduleId: 'core.media', resourceId: assetId, resourceType: 'core.media.asset', tenantId },
        revision: 1,
      },
      ownerBasis: [],
      resourceRef: { moduleId: 'catalog', resourceId: assetId, resourceType: 'catalog.document', tenantId },
      sourceRevision: '1',
    },
  });

const eligible = (identity: RepresentationIdentity): Extract<RepresentationUseObservation, { kind: 'eligible' }> => ({
  kind: 'eligible',
  ownerEvidenceRef: 'owner.current-and-purpose-evidence.1',
  scope: identity.scope,
  source: identity.source,
});

const text = 'Stock\u0000count: 42';
const bytes = encode(text);
const identity = identityFor(bytes);
const observation = eligible(identity);
const limits = Schema.decodeUnknownSync(RepresentationExtractionLimitsSchema)({
  maxBytes: 4096,
  maxCharacters: 4096,
  maxElapsedMs: 1000,
  maxFragments: 100,
});

const fixture = Effect.gen(function* fixture() {
  const store = makeInMemoryRepresentationStore();
  const initial = yield* store.ensureSource({ basis: identity.source, scope: identity.scope });
  const { source: stored } = yield* store.observe(initial, initial.fence, observation);
  if (stored.admission.kind !== 'current') {
    return yield* Effect.die('Fixture source must be current');
  }
  const source = { ...stored, admission: stored.admission };
  yield* store.ensureRepresentation(identity, attemptLimit);
  const outcome = yield* extractDeterministicText({
    identity,
    limits,
    observation,
    reader: {
      read: () =>
        Effect.succeed({
          kind: 'offered',
          offer: { body: Stream.make(bytes), mediaAssetRef: identity.source.media.resourceRef, revision: 1 },
        }),
    },
    source,
  });
  expect(outcome.kind).toBe('extracted');
  return { outcome, source, store };
});

it.effect('persists pending, processing, failed and ready; only the current attempt may settle', () =>
  Effect.gen(function* makeFixture() {
    const { outcome, source, store } = yield* fixture;
    const read = store.read(identity, observation, identity.generation);
    expect(yield* read).toEqual({ kind: 'unready', reason: 'pending' });
    const first = yield* store.begin(identity, observation);
    expect(first.kind).toBe('started');
    if (first.kind !== 'started') {
      return;
    }
    expect(yield* read).toEqual({ kind: 'unready', reason: 'processing' });
    expect(yield* store.abandon(identity, first.attempt)).toBe(true);
    expect(yield* read).toEqual({ kind: 'unready', reason: 'failed' });
    const second = yield* store.begin(identity, observation);
    expect(second.kind).toBe('started');
    if (second.kind !== 'started') {
      return;
    }
    const stale = { kind: 'rejected', reason: 'stale_attempt' };
    expect(yield* store.publish(identity, first.attempt, observation, outcome)).toEqual(stale);
    expect(yield* store.publish(identity, second.attempt, observation, outcome)).toEqual({ kind: 'published' });
    expect(yield* store.publish(identity, second.attempt, observation, outcome)).toEqual(stale);
    expect(yield* read).toMatchObject({ content: { fragments: [{ text }] }, kind: 'ready' });
    const generation = { ...identity.generation, projectionGeneration: 'text-v2' };
    const rebuilt = { ...identity, generation };
    yield* store.ensureRepresentation(rebuilt, attemptLimit);
    expect(yield* store.read(rebuilt, observation, generation)).toEqual({ kind: 'unready', reason: 'pending' });
    expect(yield* store.read(identity, observation, generation)).toEqual({
      kind: 'unready',
      reason: 'incompatible_generation',
    });
    const newer = eligible(
      decodeIdentity({ ...identity, source: { ...identity.source, sourceRevision: 'next-owner-revision' } }),
    );
    expect(yield* store.observe(source, source.fence, newer)).toMatchObject({ kind: 'updated' });
    expect(yield* read).toEqual({ kind: 'unready', reason: 'source_changed' });
  }),
);

it.effect('invalidates an in-flight attempt after a source revision change and isolates an unsupported kind', () =>
  Effect.gen(function* attemptLifecycle() {
    const { outcome, source, store } = yield* fixture;
    const unsupported = decodeIdentity({ ...identity, kind: 'ocr' });
    yield* store.ensureRepresentation(unsupported, attemptLimit);
    expect(yield* store.read(unsupported, observation, unsupported.generation)).toEqual({
      kind: 'unready',
      reason: 'unsupported',
    });
    const first = yield* store.begin(identity, observation);
    expect(first.kind).toBe('started');
    if (first.kind !== 'started') {
      return;
    }
    const newer = eligible(decodeIdentity({ ...identity, source: { ...identity.source, sourceRevision: '2' } }));
    const changed = yield* store.observe(source, source.fence, newer);
    expect(changed.kind).toBe('updated');
    expect(yield* store.observe(source, source.fence, observation)).toMatchObject({ kind: 'conflict' });
    expect(yield* store.publish(identity, first.attempt, observation, outcome)).toEqual({
      kind: 'rejected',
      reason: 'source_changed',
    });
    expect(yield* store.read(identity, newer, identity.generation)).toEqual({
      kind: 'unready',
      reason: 'source_changed',
    });
    const restored = yield* store.observe(source, changed.source.fence, observation);
    expect(restored.kind).toBe('updated');
    expect(yield* store.read(identity, observation, identity.generation)).toEqual({
      kind: 'unready',
      reason: 'invalidated',
    });
  }),
);

const decision: RepresentationRestriction = {
  decisionRef: 'owner-withdrawal-sentinel',
  measure: 'WITHDRAW',
  resourceRef: identity.source.resourceRef,
  scope: identity.scope,
};

it.effect('looks up the scoped source fence without creating a source or exposing a restriction', () =>
  Effect.gen(function* lookupSource() {
    const store = makeInMemoryRepresentationStore();
    const key = { basis: identity.source, scope: identity.scope };
    expect(yield* store.lookupSource(key)).toEqual(Option.none());
    expect(yield* store.ensureRepresentation(identity, attemptLimit).pipe(Effect.flip)).toMatchObject({
      reason: 'missing_source',
    });

    const initial = yield* store.ensureSource(key);
    const { source: current } = yield* store.observe(key, initial.fence, observation);
    expect(current.fence).toBeGreaterThan(initial.fence);
    expect(yield* store.lookupSource(key)).toEqual(Option.some(current));
    expect(yield* store.lookupSource({ ...key, scope: { ...key.scope, purposeRef: 'different-purpose' } })).toEqual(
      Option.none(),
    );

    const { source: restricted } = yield* store.restrict(key, current.fence, decision);
    expect(yield* store.lookupSource(key)).toEqual(
      Option.some({
        admission: { decisionDigest: expect.stringMatching(/^[a-f0-9]{64}$/u), kind: 'restricted' },
        basis: key.basis,
        fence: restricted.fence,
        scope: key.scope,
      }),
    );
  }),
);

it.effect('keeps a restricted source sticky across re-registration, observations and a rebuild', () =>
  Effect.gen(function* sourceRevision() {
    const { outcome, source, store } = yield* fixture;
    const first = yield* store.begin(identity, observation);
    expect(first.kind).toBe('started');
    if (first.kind !== 'started') {
      return;
    }
    const restriction = yield* store.restrict(source, source.fence, decision);
    expect(restriction).toMatchObject({ kind: 'updated', source: { fence: source.fence + 1 } });
    const replay = yield* store.restrict(source, restriction.source.fence, { ...decision });
    expect(replay).toEqual(restriction);
    const changed = yield* store.restrict(source, replay.source.fence, { ...decision, measure: 'DELETE' });
    expect(changed).toMatchObject({
      kind: 'updated',
      source: { admission: { kind: 'restricted' }, fence: replay.source.fence + 1 },
    });
    expect(yield* store.ensureSource(source)).toEqual(changed.source);
    expect(yield* store.observe(source, changed.source.fence, observation)).toEqual(changed);
    const rejected = 'source_restricted';
    expect(yield* store.publish(identity, first.attempt, observation, outcome)).toEqual({
      kind: 'rejected',
      reason: rejected,
    });
    const rebuilt = decodeIdentity({
      ...identity,
      generation: { ...identity.generation, projectionGeneration: 'text-v3' },
    });
    yield* store.ensureRepresentation(rebuilt, attemptLimit);
    expect(yield* store.begin(rebuilt, eligible(rebuilt))).toEqual({ kind: 'unready', reason: rejected });
  }),
);

it.effect('recovers the persisted token after the original begin response is lost', () =>
  Effect.gen(function* recoverAttempt() {
    const { outcome, source, store } = yield* fixture;
    yield* store.begin(identity, observation);
    const refreshed = { ...observation, ownerEvidenceRef: 'owner-refreshed' };
    const { source: newer } = yield* store.observe(source, source.fence, refreshed);
    expect(newer.fence).toBeGreaterThan(source.fence);
    const abandoned = yield* store.processingAttempt(identity);
    expect(abandoned).toEqual({
      attemptNumber: 1,
      identityKey: representationIdentityKey(identity),
      sourceFence: source.fence,
    });
    if (abandoned === undefined) {
      return;
    }
    expect(yield* store.abandon(identity, abandoned)).toBe(true);
    const replacement = yield* store.begin(identity, refreshed);
    expect(replacement).toMatchObject({ attempt: { attemptNumber: 2, sourceFence: newer.fence }, kind: 'started' });
    if (replacement.kind !== 'started') {
      return;
    }
    expect(yield* store.abandon(identity, abandoned)).toBe(false);
    expect(yield* store.publish(identity, abandoned, refreshed, outcome)).toEqual({
      kind: 'rejected',
      reason: 'stale_attempt',
    });
    expect(yield* store.publish(identity, replacement.attempt, refreshed, outcome)).toEqual({ kind: 'published' });
    expect(yield* store.processingAttempt(identity)).toBeUndefined();
  }),
);

const dialect = new PgDialect();
const bindings = (query: ReturnType<PgDialect['sqlToQuery']>, clause: RegExp) => {
  const match = clause.exec(query.sql);
  expect(match).not.toBeNull();
  return match?.slice(1).map((index) => query.params[Number(index) - 1]);
};
const digest = (key: string) => Hex.encode(sha256(utf8ToBytes(key)));
const sourceDigest = (id: RepresentationIdentity) =>
  digest(representationSourceStateKey({ basis: id.source, scope: id.scope }));

it.effect('binds exact SQL publication snapshots and initializes scoped rows without importing content', () =>
  Effect.gen(function* sqlFence() {
    const { outcome, source } = yield* fixture;
    const initial = createRepresentation(identity, attemptLimit);
    const started = beginRepresentationAttempt(initial, source, observation);
    expect(started.kind).toBe('started');
    if (started.kind !== 'started') {
      return;
    }
    const result = publishRepresentation(started.state, started.attempt, source, observation, outcome);
    expect(result.kind).toBe('published');
    const stored = toStoredRepresentationSource(source);
    const { identity: publishedIdentity } = result.state;
    const query = dialect.sqlToQuery(
      representationStoreStatements.compareAndSetRepresentation(stored, started.state, result.state),
    );
    expect(
      bindings(
        query,
        /where tenant_id = \$(?<tenant>\d+)::uuid and source_key = \$(?<key>\d+)::text\s+and fence = \$(?<fence>\d+)::bigint and snapshot = \$(?<snapshot>\d+)::text\s+for update/iu,
      ),
    ).toEqual([tenantId, sourceDigest(identity), started.attempt.sourceFence, coreSearchStableJson(stored)]);
    const published = coreSearchStableJson(result.state);
    expect(bindings(query, /set status = \$(?<status>\d+), snapshot = \$(?<snapshot>\d+)::text/iu)).toEqual([
      'ready',
      published,
    ]);
    expect(
      bindings(
        query,
        /where r\.tenant_id = \$(?<tenant>\d+)::uuid and r\.source_key = s\.source_key\s+and r\.identity_key = \$(?<identity>\d+)::text and r\.snapshot = \$(?<snapshot>\d+)::text/u,
      ),
    ).toEqual([tenantId, digest(representationIdentityKey(identity)), coreSearchStableJson(started.state)]);
    expect(published).toContain(String.raw`Stock\u0000count: 42`);
    expect(published).not.toContain('\u0000');

    const assertSourceInsert = (id: RepresentationIdentity, legalEntityId: string | null) => {
      const { scope, source: basis } = id;
      const insertedSource = dialect.sqlToQuery(representationStoreStatements.insertSource(scope, basis));
      const unavailable = coreSearchStableJson({ admission: { kind: 'unavailable' }, basis, fence: 0, scope });
      expect(
        bindings(
          insertedSource,
          /\(tenant_id, legal_entity_id, source_key, admission, fence, snapshot\)\s+values \(\$(?<tenant>\d+)::uuid, \$(?<entity>\d+)::uuid, \$(?<key>\d+)::text, \$(?<admission>\d+), \$(?<fence>\d+)::bigint, \$(?<snapshot>\d+)::text\)/u,
        ),
      ).toEqual([tenantId, legalEntityId, sourceDigest(id), 'unavailable', 0, unavailable]);
      expect(insertedSource.sql).toContain('on conflict (tenant_id, source_key) do nothing');
    };
    const legalEntityId = '00000000-0000-4000-8000-000000000004';
    const sellerIdentity = decodeIdentity({ ...identity, scope: { ...identity.scope, legalEntityId } });
    assertSourceInsert(identity, null);
    assertSourceInsert(sellerIdentity, legalEntityId);
    expect(sourceDigest(sellerIdentity)).not.toBe(sourceDigest(identity));
    const readSource = dialect.sqlToQuery(representationStoreStatements.readSource(stored));
    expect(
      bindings(readSource, /where tenant_id = \$(?<tenant>\d+)::uuid and source_key = \$(?<key>\d+)::text/u),
    ).toEqual([tenantId, sourceDigest(identity)]);

    const assertRepresentationInsert = (id: RepresentationIdentity, processing: RepresentationState['processing']) => {
      const insert = dialect.sqlToQuery(representationStoreStatements.insertRepresentation(id, attemptLimit));
      expect(
        bindings(
          insert,
          /\(tenant_id, source_key, identity_key, status, snapshot\)\s+select tenant_id, source_key, \$(?<identity>\d+)::text, \$(?<status>\d+), \$(?<snapshot>\d+)::text\s+from core\.search_representation_sources where tenant_id = \$(?<tenant>\d+)::uuid and source_key = \$(?<source>\d+)::text/u,
        ),
      ).toEqual([
        digest(representationIdentityKey(id)),
        processing.kind,
        coreSearchStableJson({ attemptLimit, attempts: 0, identity: id, processing }),
        tenantId,
        sourceDigest(id),
      ]);
      expect(insert.sql).toContain('on conflict (tenant_id, identity_key) do nothing');
    };
    assertRepresentationInsert(publishedIdentity, { kind: 'pending' });
    const unsupported = decodeIdentity({ ...publishedIdentity, kind: 'ocr' });
    assertRepresentationInsert(unsupported, createRepresentation(unsupported, attemptLimit).processing);
    expect(createRepresentation(unsupported, attemptLimit).processing.kind).toBe('unsupported');
    const read = dialect.sqlToQuery(representationStoreStatements.readRepresentation(publishedIdentity));
    expect(
      bindings(
        read,
        /join core\.search_representation_sources as s using \(tenant_id, source_key\)\s+where r\.tenant_id = \$(?<tenant>\d+)::uuid and r\.source_key = \$(?<source>\d+)::text\s+and r\.identity_key = \$(?<identity>\d+)::text/u,
      ),
    ).toEqual([tenantId, sourceDigest(identity), digest(representationIdentityKey(identity))]);
  }),
);

it.effect('binds source CAS to distinct snapshots, fences and scoped keys without leaking restriction data', () =>
  Effect.gen(function* sqlRestriction() {
    const { source, store } = yield* fixture;
    const current = toStoredRepresentationSource(source);
    const { source: restricted } = yield* store.restrict(current, current.fence, decision);
    expect(restricted).toMatchObject({
      admission: { decisionDigest: expect.stringMatching(/^[0-9a-f]{64}$/u), kind: 'restricted' },
      basis: current.basis,
      fence: current.fence + 1,
      scope: current.scope,
    });
    const other = identityFor(bytes, 'txt', '00000000-0000-4000-8000-000000000003');
    const different = yield* store.ensureSource({ basis: other.source, scope: other.scope });
    const changed = { ...different, admission: current.admission, fence: restricted.fence + 1 };
    const withOwnerPayload = { ...restricted, admission: { ...restricted.admission, restriction: decision } };
    const restrict = dialect.sqlToQuery(representationStoreStatements.compareAndSetSource(current, withOwnerPayload));
    const reject = dialect.sqlToQuery(representationStoreStatements.compareAndSetSource(withOwnerPayload, changed));
    const set =
      /set admission = \$(?<admission>\d+), fence = \$(?<fence>\d+)::bigint, snapshot = \$(?<snapshot>\d+)::text/u;
    const where =
      /where tenant_id = \$(?<tenant>\d+)::uuid and source_key = \$(?<source>\d+)::text\s+and fence = \$(?<fence>\d+)::bigint and snapshot = \$(?<snapshot>\d+)::text\s+and \$(?<expectedKey>\d+)::text = \$(?<nextKey>\d+)::text/u;
    const expected = coreSearchStableJson(restricted);
    for (const secret of ['"restriction"', '"decisionRef"', decision.decisionRef, '"measure"', decision.measure]) {
      expect(expected).not.toContain(secret);
    }
    expect(bindings(restrict, set)).toEqual(['restricted', restricted.fence, expected]);
    expect(bindings(restrict, where)).toEqual([
      tenantId,
      sourceDigest(identity),
      current.fence,
      coreSearchStableJson(current),
      sourceDigest(identity),
      sourceDigest(identity),
    ]);
    expect(bindings(reject, set)).toEqual(['current', changed.fence, coreSearchStableJson(changed)]);
    expect(bindings(reject, where)).toEqual([
      tenantId,
      sourceDigest(identity),
      restricted.fence,
      expected,
      sourceDigest(identity),
      sourceDigest(other),
    ]);
    const sameSource = dialect.sqlToQuery(
      representationStoreStatements.compareAndSetSource(restricted, {
        ...current,
        fence: restricted.fence + 1,
      }),
    );
    expect(bindings(sameSource, /and \(admission <> 'restricted' or \$(?<admission>\d+) = 'restricted'\)/u)).toEqual([
      'current',
    ]);
  }),
);
