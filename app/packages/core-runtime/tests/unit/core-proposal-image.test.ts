import { NodeCrypto } from '@effect/platform-node';
import { SecureRandom } from 'effect/crypto';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Deferred, Effect, Layer, Result, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { coreRelations } from '../../src/db/schema.ts';
import type { CoreTransaction } from '../../src/db/types.ts';
import { imageStageOwner } from '../../src/media/image-stage.ts';
import { makeDrizzleApprovalStore } from '../../src/access/approvals/drizzle-store.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { defineDatabaseIdentityEnrollment } from '../../src/db/database-identities.ts';
import { isImageEnd, protectionHash, releaseIdleProposalImage } from '../../src/media/proposal-image-terminal.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { proposalOf, mandateOf, APPROVER, TENANT } from './access-approvals-fixtures.ts';
import {
  bindingHash,
  finishClaim,
  locations,
  openReader,
  protectClaim,
  reserveClaim,
  settleWriterClaim,
} from '../../src/media/proposal-image-holds.ts';
import type { Reader } from '../../src/media/proposal-image-holds.ts';
import { scriptedPgClientLayer, testSqlConnection } from '../../src/testing/scripted-pg-client.ts';

const scope = {
  legalEntityId: '00000000-0000-4000-8000-000000000002',
  tenantId: '00000000-0000-4000-8000-000000000001',
};
const target = { linkKind: 'image', moduleKey: 'commerce.catalog', resourceId: 'synthetic', resourceType: 'product' };
const reader: Reader = {
  binding: {
    ...scope,
    actionKey: 'commerce.catalog.assign-catalog-media',
    full: { byteSize: 4, mimeType: 'image/jpeg', sha256: 'a'.repeat(64), width: 23 },
    mediaAssetId: '00000000-0000-4000-8000-000000000003',
    originalRequestHash: 'b'.repeat(64),
    ownerTargetHash: imageStageOwner(target),
    proposalInvocationId: '00000000-0000-4000-8000-000000000004',
    provider: 'r2-image:0123456789abcdef',
    requesterPrincipalId: '00000000-0000-4000-8000-000000000005',
    thumbnail: { byteSize: 4, mimeType: 'image/jpeg', sha256: 'c'.repeat(64) },
  },
  commandDigest: 'd'.repeat(64),
  executionInvocationId: '00000000-0000-4000-8000-000000000006',
  expiresAt: DateTime.toDateUtc(DateTime.makeUnsafe('2030-01-01T00:00:00Z')),
  proposalId: '00000000-0000-4000-8000-000000000007',
  readerId: '00000000-0000-4000-8000-000000000008',
};
const writerId = '00000000-0000-4000-8000-000000000009';
const staged = [{ sealedAt: null, valid: true }];
const matched = [{ id: reader.proposalId }];
const approved = [{ execution: null, status: 'approved' }];
const executed = [{ execution: reader.executionInvocationId, status: 'executed' }];
const expired = [{ execution: null, status: 'expired' }];
const scoped = (tx: CoreTransaction) => ({
  insert: tx.insert.bind(tx),
  scope,
  select: tx.select.bind(tx),
  update: tx.update.bind(tx),
});
// Synthetic rows exercise the actual Drizzle statement, parameter ordering and rollback protocol. No real PG.
const fixture = Effect.fn('ProposalImageTest.fixture')(function* fixture(
  rows: readonly (readonly object[])[],
  before: (query: string) => Effect.Effect<void> = () => Effect.void,
) {
  const statements: string[] = [];
  const bindings: (readonly unknown[])[] = [];
  const conn = testSqlConnection((query, params) => {
    statements.push(query);
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(query)) {
      return before(query).pipe(Effect.as([]));
    }
    const response = rows[bindings.length];
    bindings.push(params);
    return response === undefined ? Effect.die('Unexpected query') : before(query).pipe(Effect.as(response));
  });
  const pg = scriptedPgClientLayer(Effect.succeed(conn)).pipe(Layer.provide(Reactivity.layer));
  const db = yield* makeWithDefaults({ relations: coreRelations }).pipe(Effect.provide(yield* Layer.build(pg)));
  return { bindings, db, statements };
});

const parts = locations(reader.binding).map(
  ({ byteSize, contentSha256, height, mimeType, rendition, storageKey, width }) => ({
    byteSize,
    contentSha256,
    height: height ?? null,
    mimeType,
    object: true,
    rendition,
    storageKey,
    width: width ?? null,
  }),
);
const end = {
  commandDigest: reader.commandDigest,
  expiresAt: reader.expiresAt,
  proposalId: reader.proposalId,
  proposalInvocationId: reader.binding.proposalInvocationId,
  requesterPrincipalId: reader.binding.requesterPrincipalId,
  status: 'expired',
  tenantId: scope.tenantId,
} as const;
const protectedRow = (sealed = false, identity: Parameters<typeof protectionHash>[0] = end) => {
  const b = reader.binding;
  const row = {
    actionKey: b.actionKey,
    bindingHash: bindingHash(b),
    byteSize: BigInt(b.full.byteSize),
    fullSha256: b.full.sha256,
    legalEntityId: scope.legalEntityId,
    mediaAssetId: b.mediaAssetId,
    mimeType: b.full.mimeType,
    originalRequestHash: b.originalRequestHash,
    protectionHash: '',
    provider: b.provider,
    sealed,
    storageKey: deriveMediaStorageKey(b),
    thumbnailSha256: b.thumbnail?.sha256 ?? null,
    writerId,
  };
  return {
    ...row,
    protectionHash: protectionHash(identity, { ...row, sealedParts: sealed ? parts : null }),
    thumbnailSha256: sealed ? null : row.thumbnailSha256,
  };
};
it.effect('the pre-PUT writer and pending freeze share one private proposal-only identity', () =>
  Effect.gen(function* reserve() {
    const { binding } = reader;
    const { bindings, db, statements } = yield* fixture([
      matched,
      [],
      matched,
      [],
      [{ execution: null, status: 'pending' }],
      staged,
      matched,
      matched,
    ]);
    expect(yield* db.transaction((tx) => reserveClaim(scoped(tx), binding, writerId))).toEqual({
      readOnly: false,
      sealedAt: null,
    });
    expect(bindings[0]).toContain('received');
    expect(bindings[0]).not.toContain('running');
    expect(statements[2]).toMatch(/media_assets.*for update/u);
    expect(statements[3]).toContain('insert into "core"."media_assets"');
    expect(statements[4]).toContain('insert into "core"."media_proposal_images"');
    expect(bindings[2]).toContain(bindingHash(binding));
    expect(bindings[2]).not.toContain(imageStageOwner(target));
    expect(bindings[3]).toContain(writerId);
    yield* db.transaction((tx) => protectClaim(scoped(tx), reader, writerId, true, false));
    expect(statements[7]).toContain('access_frozen_commands');
    expect(statements[7]).toContain('for update of');
    expect(bindings[4]).toEqual(
      expect.arrayContaining([
        reader.commandDigest,
        reader.proposalId,
        binding.actionKey,
        binding.requesterPrincipalId,
        binding.originalRequestHash,
        binding.proposalInvocationId,
      ]),
    );
    expect(bindings[6]).toContain(writerId);
    expect(bindings[6]).toContain(protectedRow().protectionHash);
    expect(statements[9]).toMatch(/writer_id.*proposal_id" is null/u);
    expect(statements[10]).toContain('clock_timestamp()');
  }),
);

it.effect('an approved reader is not an execution receipt and a different executed operation cannot adopt', () =>
  Effect.gen(function* execution() {
    for (const rows of [approved, [{ execution: writerId, status: 'executed' }], expired, []]) {
      const { db, statements } = yield* fixture([rows]);
      const result = yield* Effect.result(
        db.transaction((tx) => finishClaim(scoped(tx), { hold: reader, kind: 'adopt' })),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(statements.at(-1)).toBe('ROLLBACK');
      expect(statements).toHaveLength(3);
    }
    const { bindings, db, statements } = yield* fixture([executed, staged, matched]);
    yield* db.transaction((tx) => finishClaim(scoped(tx), { hold: reader, kind: 'adopt' }));
    expect(statements[3]).toMatch(/released_at.*clock_timestamp\(\).*reader_id.*execution_invocation_id/u);
    expect(bindings[2]).toEqual(
      expect.arrayContaining([
        reader.executionInvocationId,
        reader.readerId,
        reader.proposalId,
        bindingHash(reader.binding),
      ]),
    );
  }),
);

it.effect('approval fences one reader, rejects collisions, and only its exact abort restores an idle hold', () =>
  Effect.gen(function* abort() {
    const { bindings, db, statements } = yield* fixture([
      approved,
      staged,
      matched,
      approved,
      staged,
      [],
      approved,
      staged,
      matched,
    ]);
    yield* db.transaction((tx) => openReader(scoped(tx), reader));
    expect(bindings[0]).toContain('proposed');
    expect(statements[1]).toContain('clock_timestamp()');
    expect(statements[3]).toMatch(/reader_id" is null/u);
    const conflict = yield* Effect.result(
      db.transaction((tx) => openReader(scoped(tx), { ...reader, readerId: writerId })),
    );
    expect(Result.isFailure(conflict)).toBe(true);
    yield* db.transaction((tx) => finishClaim(scoped(tx), { hold: reader, kind: 'abort' }));
    expect(statements.at(-2)).not.toContain('clock_timestamp()');
    expect(bindings.at(-1)).toEqual(
      expect.arrayContaining([reader.readerId, reader.executionInvocationId, reader.proposalId]),
    );
  }),
);

it.effect('terminal release needs the verified frozen identity and an idle, unambiguous writer', () =>
  Effect.gen(function* terminal() {
    for (const status of ['pending', 'approved', 'executed', 'unknown']) {
      expect(isImageEnd(status)).toBe(false);
    }
    for (const status of ['rejected', 'lapsed', 'expired'] as const) {
      const { bindings, db, statements } = yield* fixture([[protectedRow()], matched]);
      expect(yield* db.transaction((tx) => releaseIdleProposalImage(tx, { ...end, status }))).toBe(true);
      expect(bindings[0]).toEqual(
        expect.arrayContaining([status, 'proposed', end.commandDigest, end.proposalId, end.proposalInvocationId]),
      );
      expect(statements[1]).toMatch(
        /access_frozen_commands.*reader_id" is null.*image_stage_repeated.*image_stage_verified_at.*for update of "media_assets"/u,
      );
      expect(statements[2]).toMatch(/released_at.*clock_timestamp.*reader_id" is null.*writer_id.*protection_hash/u);
      expect(bindings[1]).toEqual(
        expect.arrayContaining([writerId, protectedRow().protectionHash, bindingHash(reader.binding)]),
      );
    }
    for (const delta of [
      { protectionHash: null },
      { writerId: end.proposalId },
      { bindingHash: reader.commandDigest },
      { thumbnailSha256: null },
      { storageKey: 'bad' },
      { originalRequestHash: 'other' },
      { legalEntityId: null },
      { mediaAssetId: writerId },
    ]) {
      const { db, statements } = yield* fixture([[{ ...protectedRow(), ...delta }]]);
      expect(yield* db.transaction((tx) => releaseIdleProposalImage(tx, end))).toBe(false);
      expect(statements).toHaveLength(3);
    }
    for (const delta of [
      { expiresAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)) },
      { commandDigest: 'other' },
      { tenantId: writerId },
      { proposalInvocationId: writerId },
    ]) {
      const { db } = yield* fixture([[protectedRow()]]);
      expect(yield* db.transaction((tx) => releaseIdleProposalImage(tx, { ...end, ...delta }))).toBe(false);
    }
    for (const returned of [
      parts.slice(0, 1),
      parts.map((row) => ({ ...row, object: false })),
      parts.map((row) => ({ ...row, width: 42 })),
      parts,
    ]) {
      const { db } = yield* fixture([[protectedRow(true)], returned, matched]);
      expect(yield* db.transaction((tx) => releaseIdleProposalImage(tx, end))).toBe(returned === parts);
    }
    const { db } = yield* fixture([[protectedRow()], []]);
    expect(yield* db.transaction((tx) => releaseIdleProposalImage(tx, end))).toBe(false);
  }),
);

const acting = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: writerId,
    authContextRef: 'better-auth-session:proposal',
    authMethod: 'session',
    principalId: APPROVER.principalId,
    tenantId: TENANT,
  }),
  correlationId: 'proposal',
};
const installed = [{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: TENANT }];
const proposal = proposalOf();
const expiry = {
  expectedStatus: 'pending',
  proposal: { ...proposal, endedAt: proposal.expiresAt, status: 'expired' },
  reason: 'expired',
} as const;
const storeFor = (executor: Parameters<typeof makeDrizzleApprovalStore>[0]['executor']) =>
  SecureRandom.SecureRandom.pipe(
    Effect.map((crypto) =>
      makeDrizzleApprovalStore({ enrollment: defineDatabaseIdentityEnrollment([]), executor }, crypto),
    ),
  );
it.layer(NodeCrypto.layer)('terminal approval transitions', (suite) => {
  suite.effect(
    'only the winning terminal CAS touches a hold, never an unrelated approval or a missing invocation',
    () =>
      Effect.gen(function* transitions() {
        const stale = yield* fixture([installed, []]);
        expect(Result.isFailure(yield* Effect.result((yield* storeFor(stale.db)).recordEnd(acting, expiry)))).toBe(
          true,
        );
        expect(stale.statements.at(-1)).toBe('ROLLBACK');
        const ordinary = yield* fixture([installed, [{ actionInvocationId: null }], []]);
        yield* (yield* storeFor(ordinary.db)).recordEnd(acting, expiry);
        const approval = yield* fixture([installed, [{ actionInvocationId: writerId }], [], []]);
        yield* (yield* storeFor(approval.db)).save(acting, { expectedStatus: 'pending', proposal: mandateOf() });
        for (const tx of [ordinary, approval]) {
          expect(tx.statements.join(' ')).not.toContain('media_proposal_images');
          expect(tx.statements.at(-1)).toBe('COMMIT');
        }
      }),
  );

  suite.effect(
    'expiry and confirmed reader abort converge in both lock orders; stale nonce cannot end a newer read',
    () =>
      Effect.gen(function* race() {
        const identity = {
          ...end,
          commandDigest: proposal.commandDigest,
          expiresAt: proposal.expiresAt,
          proposalId: proposal.id,
          requesterPrincipalId: proposal.requester.principalId,
          tenantId: TENANT,
        };
        const hold = {
          ...reader,
          ...identity,
          binding: { ...reader.binding, requesterPrincipalId: identity.requesterPrincipalId, tenantId: TENANT },
        };
        const row = protectedRow(false, identity);
        const correct = {
          ...row,
          bindingHash: bindingHash(hold.binding),
          storageKey: deriveMediaStorageKey({ ...scope, mediaAssetId: row.mediaAssetId, tenantId: TENANT }),
        };
        correct.protectionHash = protectionHash(identity, { ...correct, sealedParts: null });
        for (const terminalFirst of [true, false]) {
          const winnerDone = yield* Deferred.make<boolean>();
          const waiting = yield* Deferred.make<boolean>();
          const gate = (first: boolean) => (query: string) => {
            if (query === 'COMMIT' && first) {
              return Deferred.succeed(winnerDone, true).pipe(Effect.asVoid);
            }
            if (!query.includes('access_proposals')) {
              return Effect.void;
            }
            return first
              ? Deferred.await(waiting).pipe(Effect.asVoid)
              : Deferred.succeed(waiting, true).pipe(Effect.andThen(Deferred.await(winnerDone)), Effect.asVoid);
          };
          const terminal = yield* fixture(
            [
              installed,
              [{ actionInvocationId: end.proposalInvocationId }],
              ...(terminalFirst ? [[]] : [[correct], matched]),
              [],
            ],
            gate(terminalFirst),
          );
          const abort = yield* fixture(
            [terminalFirst ? expired : approved, staged, matched, ...(terminalFirst ? [[correct], matched] : [])],
            gate(!terminalFirst),
          );
          yield* Effect.all(
            [
              (yield* storeFor(terminal.db)).recordEnd(acting, { ...expiry, expectedStatus: 'approved' }),
              abort.db.transaction((tx) =>
                finishClaim({ ...scoped(tx), scope: { ...scope, tenantId: TENANT } }, { hold, kind: 'abort' }),
              ),
            ],
            { concurrency: 2 },
          );
          const all = [...terminal.statements, ...abort.statements];
          expect(all.filter((q) => q.includes('set "released_at" = clock_timestamp()'))).toHaveLength(1);
          expect(terminal.statements[2]).toContain('update "core"."access_proposals"');
          expect(abort.statements[1]).toContain('for update of "access_proposals"');
          expect(abort.statements[2]).toContain('for update');
          expect(terminal.statements.at(-1)).toBe('COMMIT');
          expect(abort.statements.at(-1)).toBe('COMMIT');
        }
        const stale = yield* fixture([expired, staged, []]);
        expect(
          Result.isFailure(
            yield* Effect.result(
              stale.db.transaction((tx) => finishClaim(scoped(tx), { hold: reader, kind: 'abort' })),
            ),
          ),
        ).toBe(true);
        expect(stale.statements.at(-1)).toBe('ROLLBACK');
      }),
  );
});
it.effect('sealed Catalog shares no reader or writer and requires every exact external rendition', () =>
  Effect.gen(function* sealed() {
    const sealedAsset = [{ sealedAt: '2026-03-01T00:00:00Z', valid: true }];
    for (const rows of [
      parts.slice(0, 1),
      parts.map((row) => ({ ...row, object: false })),
      parts.map((row) => ({ ...row, width: 999 })),
    ]) {
      const { db, statements } = yield* fixture([approved, sealedAsset, rows]);
      expect(Result.isFailure(yield* Effect.result(db.transaction((tx) => openReader(scoped(tx), reader))))).toBe(true);
      expect(statements.at(-1)).toBe('ROLLBACK');
    }
    const { bindings, db, statements } = yield* fixture([
      matched,
      sealedAsset,
      parts,
      [],
      [],
      matched,
      sealedAsset,
      parts,
      [],
      [],
    ]);
    for (const proposalInvocationId of [reader.binding.proposalInvocationId, reader.executionInvocationId]) {
      yield* db.transaction((tx) => reserveClaim(scoped(tx), { ...reader.binding, proposalInvocationId }, writerId));
    }
    expect(statements.filter((query) => query.includes('insert into "core"."media_proposal_images"'))).toHaveLength(2);
    expect(statements.join(' ')).not.toContain('insert into "core"."media_assets"');
    expect(bindings[4]).not.toEqual(bindings[9]);
  }),
);

const sealedTime = DateTime.toDateUtc(DateTime.makeUnsafe('2026-03-01T00:00:00Z'));
const lockedAsset = (sealedAt: Date | null) =>
  sealedAt === null ? [staged] : [[{ sealedAt: sealedAt.toISOString(), valid: true }], parts];
// Feed the exact seal emitted by the SQL write back to the retry. A raw binding, a new writer, or an
// interrupted park has no such proof, even if a provider read would have matched both digests.
const settle = Effect.fn('ProposalImageTest.settle')(function* settle(sealedAt: Date | null, nonce: string) {
  const { bindings, db, statements } = yield* fixture([
    matched,
    ...lockedAsset(sealedAt),
    matched,
    ...(sealedAt === null ? [matched] : []),
  ]);
  yield* db.transaction((tx) => settleWriterClaim(scoped(tx), reader.binding, nonce, sealedAt));
  const query = sealedAt === null ? 2 : 3;
  expect(statements[1]).toMatch(/action_invocations.*not exists.*access_proposals.*for update/u);
  expect(bindings[0]).toEqual(
    expect.arrayContaining([
      'received',
      'rejected',
      reader.binding.originalRequestHash,
      reader.binding.proposalInvocationId,
    ]),
  );
  expect(statements[query + 1]).toMatch(
    /settled_writer_hash.*released_at.*clock_timestamp.*writer_id.*proposal_id" is null.*reader_id" is null.*released_at" is null/u,
  );
  expect(bindings[query]).toEqual(expect.arrayContaining([nonce, bindingHash(reader.binding)]));
  if (sealedAt === null) {
    expect(statements[4]).toMatch(
      /image_stage_verified_at.*clock_timestamp.*image_stage_repeated.*image_stage_writer_id.*image_stage_verified_at" is null/u,
    );
  } else {
    expect(statements.join(' ')).not.toContain('update "core"."media_assets"');
  }
  const settledWriterHash = yield* Schema.decodeUnknownEffect(Schema.String)(bindings[query]?.[0]);
  return { settledWriterHash, writerId: nonce };
});

it.effect(
  'a rolled-back park retries by readback only, repeatedly, without a new provider writer or duplicate claim',
  () =>
    Effect.gen(function* retry() {
      for (const sealedAt of [null, sealedTime]) {
        let previous = writerId;
        for (const next of [reader.readerId, reader.executionInvocationId]) {
          const prior = yield* settle(sealedAt, previous);
          const { bindings, db, statements } = yield* fixture([
            matched,
            ...lockedAsset(sealedAt),
            [prior],
            matched,
            ...(sealedAt === null ? [matched] : []),
          ]);
          expect(yield* db.transaction((tx) => reserveClaim(scoped(tx), reader.binding, next))).toEqual({
            readOnly: true,
            sealedAt,
          });
          expect(bindings[0]).not.toContain('rejected');
          expect(statements.join(' ')).not.toContain('insert into');
          const query = sealedAt === null ? 3 : 4;
          expect(statements[query]).toMatch(/media_proposal_images.*for update/u);
          expect(statements[query + 1]).toMatch(
            /update .*media_proposal_images.*writer_id.*proposal_id" is null.*released_at" is not null.*settled_writer_hash/u,
          );
          expect(bindings[query]).toEqual(
            expect.arrayContaining([next, previous, prior.settledWriterHash, bindingHash(reader.binding)]),
          );
          if (sealedAt === null) {
            expect(bindings[4]).toEqual(expect.arrayContaining([previous, next, reader.binding.proposalInvocationId]));
            expect(statements[5]).toMatch(/image_stage_verified_at" is not null/u);
          }
          previous = next;
        }
      }
    }),
);

it.effect('parked, active, uncertain and mismatched claims cannot be retried or settled by age or key collision', () =>
  Effect.gen(function* refusal() {
    const prior = yield* settle(null, writerId);
    for (const conflict of [
      [],
      [{ settledWriterHash: null, writerId }],
      [{ ...prior, writerId: reader.readerId }],
      [{ ...prior, settledWriterHash: reader.commandDigest }],
    ]) {
      const { db, statements } = yield* fixture([matched, staged, conflict]);
      expect(
        Result.isFailure(
          yield* Effect.result(
            db.transaction((tx) => reserveClaim(scoped(tx), reader.binding, reader.executionInvocationId)),
          ),
        ),
      ).toBe(true);
      expect(statements.at(-1)).toBe('ROLLBACK');
    }
    for (const change of [
      { ownerTargetHash: 'other' },
      { originalRequestHash: 'other' },
      { provider: 'r2-image:fedcba9876543210' },
      { mediaAssetId: reader.readerId },
      { actionKey: 'other' },
      { thumbnail: reader.binding.full },
    ]) {
      const { db } = yield* fixture([matched, staged, [prior]]);
      expect(
        Result.isFailure(
          yield* Effect.result(
            db.transaction((tx) => reserveClaim(scoped(tx), { ...reader.binding, ...change }, reader.readerId)),
          ),
        ),
      ).toBe(true);
    }
    for (const rows of [
      [[]],
      [matched, []],
      [matched, staged, []],
      [matched, staged, matched, []],
      [matched, ...lockedAsset(sealedTime)],
    ]) {
      const { db, statements } = yield* fixture(rows);
      expect(
        Result.isFailure(
          yield* Effect.result(db.transaction((tx) => settleWriterClaim(scoped(tx), reader.binding, writerId, null))),
        ),
      ).toBe(true);
      expect(statements.at(-1)).toBe('ROLLBACK');
    }
    for (const rows of [
      [[]],
      [matched, [{ sealedAt: null, valid: false }]],
      [matched, staged, [prior], []],
      [matched, staged, [prior], matched, []],
      [matched, ...lockedAsset(sealedTime), [prior]],
    ]) {
      const { db, statements } = yield* fixture(rows);
      expect(
        Result.isFailure(
          yield* Effect.result(db.transaction((tx) => reserveClaim(scoped(tx), reader.binding, reader.readerId))),
        ),
      ).toBe(true);
      expect(statements.at(-1)).toBe('ROLLBACK');
    }
  }),
);

it.effect('a delayed abort and park cannot clear or adopt the newer writer after its reservation commits', () =>
  Effect.gen(function* competing() {
    const prior = yield* settle(null, writerId);
    const locked = yield* Deferred.make<boolean>();
    const committed = yield* Deferred.make<boolean>();
    const retry = yield* fixture([matched, staged, [prior], matched, matched], (query) => {
      if (query === 'COMMIT') {
        return Deferred.succeed(committed, true).pipe(Effect.asVoid);
      }
      return query.includes('action_invocations') ? Deferred.await(locked).pipe(Effect.asVoid) : Effect.void;
    });
    const stale = yield* fixture([matched, staged, []], (query) =>
      query.includes('action_invocations')
        ? Deferred.succeed(locked, true).pipe(Effect.andThen(Deferred.await(committed)), Effect.asVoid)
        : Effect.void,
    );
    const [, result] = yield* Effect.all(
      [
        retry.db.transaction((tx) => reserveClaim(scoped(tx), reader.binding, reader.readerId)),
        Effect.result(stale.db.transaction((tx) => settleWriterClaim(scoped(tx), reader.binding, writerId, null))),
      ],
      { concurrency: 2 },
    );
    expect(Result.isFailure(result)).toBe(true);
    expect(stale.bindings[2]).toContain(writerId);
    expect(stale.bindings[2]).not.toContain(reader.readerId);
    expect(stale.statements.at(-1)).toBe('ROLLBACK');
    const park = yield* fixture([[{ execution: null, status: 'pending' }], staged, []]);
    expect(
      Result.isFailure(
        yield* Effect.result(park.db.transaction((tx) => protectClaim(scoped(tx), reader, writerId, true, false))),
      ),
    ).toBe(true);
    expect(park.bindings[2]).toContain(writerId);
    expect(park.statements.at(-1)).toBe('ROLLBACK');
  }),
);

it.effect('a Catalog UUID round-trips through PostgreSQL lowercase without changing the exact frozen binding', () =>
  Effect.gen(function* uuidRoundTrip() {
    const binding = { ...reader.binding, mediaAssetId: 'ABCDABCD-ABCD-4000-8000-0123456789AB' };
    const lower = { ...binding, mediaAssetId: binding.mediaAssetId.toLowerCase() };
    expect(bindingHash(binding)).not.toBe(bindingHash(lower));
    for (const sealedAt of [null, sealedTime]) {
      const sealed = sealedAt !== null;
      const actualParts = parts.map((part) => ({
        ...part,
        storageKey: locations(binding).find((location) => location.rendition === part.rendition)?.storageKey,
      }));
      const freeze = yield* fixture([
        [{ execution: null, status: 'pending' }],
        ...(sealed ? [[{ sealedAt: sealedTime.toISOString(), valid: true }], actualParts] : [staged]),
        matched,
        ...(sealed ? [] : [matched]),
      ]);
      yield* freeze.db.transaction((tx) => protectClaim(scoped(tx), { ...reader, binding }, writerId, !sealed, sealed));
      const seal = yield* Schema.decodeUnknownEffect(Schema.String)(freeze.bindings[sealed ? 3 : 2]?.[0]);
      const stored = {
        ...protectedRow(sealed),
        bindingHash: bindingHash(binding),
        mediaAssetId: lower.mediaAssetId,
        protectionHash: seal,
        storageKey: deriveMediaStorageKey(lower),
      };
      for (const status of ['rejected', 'lapsed', 'expired'] as const) {
        const terminal = yield* fixture([[stored], ...(sealed ? [actualParts] : []), matched]);
        expect(yield* terminal.db.transaction((tx) => releaseIdleProposalImage(tx, { ...end, status }))).toBe(true);
        expect(terminal.bindings.at(-1)).toContain(bindingHash(binding));
      }
      for (const delta of [
        { mediaAssetId: reader.binding.mediaAssetId, storageKey: deriveMediaStorageKey(reader.binding) },
        { bindingHash: bindingHash(lower) },
      ]) {
        const different = yield* fixture([[{ ...stored, ...delta }], ...(sealed ? [actualParts] : [])]);
        expect(yield* different.db.transaction((tx) => releaseIdleProposalImage(tx, end))).toBe(false);
        expect(different.statements.at(-1)).toBe('COMMIT');
      }
    }
  }),
);

it.effect('settlement canonicalizes only its SQL writer nonce; changing the input spelling is not an exact retry', () =>
  Effect.gen(function* writerUuid() {
    const binding = { ...reader.binding, mediaAssetId: 'ABCDABCD-ABCD-4000-8000-0123456789AB' };
    const nonce = 'AAAAAAAA-AAAA-4000-8000-0123456789AB';
    const close = yield* fixture([matched, staged, matched, matched]);
    yield* close.db.transaction((tx) => settleWriterClaim(scoped(tx), binding, nonce, null));
    const prior = [{ settledWriterHash: close.bindings[2]?.[0], writerId: nonce.toLowerCase() }];
    const retry = yield* fixture([matched, staged, prior, matched, matched]);
    expect(yield* retry.db.transaction((tx) => reserveClaim(scoped(tx), binding, writerId))).toEqual({
      readOnly: true,
      sealedAt: null,
    });
    for (const [next, mediaAssetId] of [
      [nonce, binding.mediaAssetId],
      [writerId, binding.mediaAssetId.toLowerCase()],
    ] as const) {
      const wrong = yield* fixture([matched, staged, prior]);
      expect(
        Result.isFailure(
          yield* Effect.result(
            wrong.db.transaction((tx) => reserveClaim(scoped(tx), { ...binding, mediaAssetId }, next)),
          ),
        ),
      ).toBe(true);
      expect(wrong.statements.at(-1)).toBe('ROLLBACK');
    }
  }),
);
