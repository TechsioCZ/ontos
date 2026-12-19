import { NodeCrypto } from '@effect/platform-node';
import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { decideServing } from '../../../src/domain/revisions.ts';
import type { ServingInput } from '../../../src/domain/revisions.ts';
import { schemaWorld, refusalOf } from '../../support/schema-world.fixture.ts';
import { earlier, epoch, invalidations, later, now, revisionA } from '../../unit/domain/fixtures.ts';

const S = '"channel_publication"';

/** Absent values come back as empty text and zero, so the tests read plain strings and numbers. */
const Found = Schema.Struct({
  artifact_id: Schema.String,
  chunk_count: Schema.Number,
  reason: Schema.String,
  revision_id: Schema.String,
  serve: Schema.Boolean,
});
const ChunkText = Schema.Struct({ text: Schema.String });

type World = Effect.Success<typeof schemaWorld>;

const find = (world: World, key: string, name?: string) =>
  world.selectAsRuntime(
    Found,
    `SELECT serve, coalesce(reason, '') AS reason, coalesce(revision_id::text, '') AS revision_id, coalesce(artifact_id::text, '') AS artifact_id, coalesce(chunk_count, 0)::int AS chunk_count FROM ${S}.find_public_document($1, $2)`,
    [key, name ?? null],
  );

const chunk = (world: World, key: string, revisionId: string, artifactId: string, number = 0) =>
  world.selectAsRuntime(
    ChunkText,
    `SELECT convert_from(bytes, 'UTF8') AS text FROM ${S}.read_public_document_chunk($1, $2, $3, $4)`,
    [key, revisionId, artifactId, number],
  );

const publishedBase = {
  activationEpoch: epoch(1),
  invalidationSequenceSeen: invalidations(0),
  revisionId: revisionA,
  validUntil: later,
};

const servedBase = (): ServingInput => ({
  intent: { _tag: 'Active', epoch: epoch(1) },
  invalidationSequence: invalidations(0),
  now,
  published: publishedBase,
});

const domainAnswer = (input: ServingInput) => {
  const decision = decideServing(input);
  return Predicate.isTagged(decision, 'Serve')
    ? { reason: '', serve: true }
    : { reason: decision.reason, serve: false };
};

const publishedSitemap = Effect.fnUntraced(function* publishedSitemap(
  world: World,
  options: { validForSeconds?: number } = {},
) {
  const target = yield* world.seedTarget('SITEMAP');
  const revision = yield* world.buildRevision(target, options);
  yield* world.publish(target, revision.revisionId);
  return { revision, target };
});

/*
 * The routine owner is a superuser in this environment and so bypasses row-level security by privilege; these tests
 * therefore do not claim that the policies serve the routines. They prove what the routines answer, as the runtime role
 * without any scope, and that the answer is the one the domain decision gives.
 */
it.layer(NodeCrypto.layer, { excludeTestServices: true })('Channel Publication schema: public routines', (suite) => {
  suite.effect(
    'answers what the domain decision answers for a published, withdrawn, invalidated or expired target',
    () =>
      Effect.scoped(
        Effect.gen(function* verifyServingParity() {
          const world = yield* schemaWorld;

          const served = yield* publishedSitemap(world, { validForSeconds: 600 });
          expect((yield* find(world, served.target.publicKey))[0]).toMatchObject(domainAnswer(servedBase()));

          const unissued = yield* world.seedTarget('SITEMAP');
          const { published: _published, ...notIssued } = servedBase();
          expect((yield* find(world, unissued.publicKey))[0]).toMatchObject(domainAnswer(notIssued));

          // The window between a withdrawal and the removal of the pointer: the document is already not served.
          yield* world.withdraw(served.target);
          expect((yield* find(world, served.target.publicKey))[0]).toMatchObject(
            domainAnswer({ ...servedBase(), intent: { _tag: 'Withdrawn', epoch: epoch(1) } }),
          );

          const invalidated = yield* publishedSitemap(world);
          yield* world.run(
            `INSERT INTO ${S}.invalidation (tenant_id, target_id, sequence, reason, observed_at, business_intent_key) VALUES ($1, $2, 1, 'OWNER_SIGNAL', now(), $3)`,
            [invalidated.target.tenantId, invalidated.target.targetId, `inv-${invalidated.target.targetId}`],
          );
          expect((yield* find(world, invalidated.target.publicKey))[0]).toMatchObject(
            domainAnswer({ ...servedBase(), invalidationSequence: invalidations(1) }),
          );

          const expiring = yield* publishedSitemap(world, { validForSeconds: 1 });
          yield* Effect.sleep('1500 millis');
          expect((yield* find(world, expiring.target.publicKey))[0]).toMatchObject(
            domainAnswer({
              ...servedBase(),
              published: { ...publishedBase, validUntil: earlier },
            }),
          );
        }),
      ),
  );

  suite.effect('answers nothing for an unknown, malformed or empty key', () =>
    Effect.scoped(
      Effect.gen(function* verifyUnknownKeys() {
        const world = yield* schemaWorld;
        const { target } = yield* publishedSitemap(world);
        const swapped = `${target.publicKey.slice(0, -1)}${target.publicKey.endsWith('a') ? 'b' : 'a'}`;
        const answers = yield* Effect.all([
          find(world, swapped),
          find(world, 'short'),
          find(world, `${target.publicKey}!`),
          find(world, ''),
          find(world, target.publicKey, 'no-such-part.xml'),
        ]);
        expect(answers.map((rows) => rows.length)).toEqual([0, 0, 0, 0, 0]);
      }),
    ),
  );

  suite.effect(
    'streams the bytes of exactly the announced published revision, and stops when it is superseded or withdrawn',
    () =>
      Effect.scoped(
        Effect.gen(function* verifyChunks() {
          const world = yield* schemaWorld;
          const { revision, target } = yield* publishedSitemap(world);
          const [found] = yield* find(world, target.publicKey);
          expect(found?.revision_id).toBe(revision.revisionId);
          expect(found?.chunk_count).toBe(2);
          const artifactId = found?.artifact_id ?? '';
          expect(
            (yield* chunk(world, target.publicKey, revision.revisionId, artifactId, 0)).map((row) => row.text),
          ).toEqual(['abc']);
          expect(
            (yield* chunk(world, target.publicKey, revision.revisionId, artifactId, 1)).map((row) => row.text),
          ).toEqual(['def']);
          expect(yield* chunk(world, target.publicKey, revision.revisionId, artifactId, 2)).toEqual([]);
          // The primary document is answered at the key itself; a part name never reaches it.
          expect(yield* find(world, target.publicKey, 'document.xml')).toEqual([]);

          // Another revision's id never opens these bytes, and an unannounced artifact opens nothing.
          const next = yield* world.buildRevision(target);
          expect(yield* chunk(world, target.publicKey, next.revisionId, artifactId, 0)).toEqual([]);
          expect(yield* chunk(world, target.publicKey, revision.revisionId, next.artifactId, 0)).toEqual([]);

          yield* world.publish(target, next.revisionId, revision.revisionId);
          // The earlier announcement is stale: it must fail now, even though the key is still valid.
          expect(yield* chunk(world, target.publicKey, revision.revisionId, artifactId, 0)).toEqual([]);
          const [switched] = yield* find(world, target.publicKey);
          expect(switched?.revision_id).toBe(next.revisionId);
          expect(
            (yield* chunk(world, target.publicKey, next.revisionId, switched?.artifact_id ?? '', 0)).map(
              (row) => row.text,
            ),
          ).toEqual(['abc']);

          // Withdrawn while the pointer still exists: nothing streams, not even the revision the response announced.
          yield* world.withdraw(target);
          expect(yield* chunk(world, target.publicKey, next.revisionId, switched?.artifact_id ?? '', 0)).toEqual([]);
          expect((yield* find(world, target.publicKey))[0]).toMatchObject({ reason: 'WITHDRAWN', serve: false });
        }),
      ),
  );

  suite.effect(
    'refuses both public routines inside an operational scope (42501) and gives the runtime no other way in',
    () =>
      Effect.scoped(
        Effect.gen(function* verifyScopeRefusal() {
          const world = yield* schemaWorld;
          const { target } = yield* publishedSitemap(world);
          const scoped = yield* Effect.all([
            refusalOf(
              world.asTenantSql(target.tenantId, `SELECT * FROM ${S}.find_public_document($1, $2)`, [
                target.publicKey,
                null,
              ]),
            ),
            refusalOf(
              world.asTenantSql(
                target.tenantId,
                `SELECT * FROM ${S}.read_public_document_chunk($1, gen_random_uuid(), gen_random_uuid(), 0)`,
                [target.publicKey],
              ),
            ),
          ]);
          expect(scoped.map((refusal) => refusal.code)).toEqual(['42501', '42501']);
          const stored = yield* world.select(
            Schema.Struct({ digest_length: Schema.Number }),
            `SELECT octet_length(public_key_digest) AS digest_length FROM ${S}.publication_target WHERE tenant_id = $1 AND id = $2`,
            [target.tenantId, target.targetId],
          );
          expect(stored[0]?.digest_length).toBe(32);
        }),
      ),
  );
});
