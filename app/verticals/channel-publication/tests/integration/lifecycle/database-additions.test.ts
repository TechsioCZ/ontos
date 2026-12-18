import { NodeCrypto } from '@effect/platform-node';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { schemaWorld, refusalOf, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';

const S = '"channel_publication"';
const Admissible = Schema.Struct({ reason: Schema.OptionFromNullOr(Schema.String), serve: Schema.Boolean });
const Probe = Schema.Struct({
  readable_chunks: Schema.Number,
  reason: Schema.String,
  serve: Schema.Boolean,
});

type World = Effect.Success<typeof schemaWorld>;

const addArtifact = Effect.fnUntraced(function* addArtifact(
  world: World,
  target: SeededTarget,
  revisionId: string,
  name: string,
) {
  yield* world.run(
    `INSERT INTO ${S}.revision_artifact (tenant_id, id, target_id, revision_id, name, kind, content_type, byte_length, chunk_count, sha256, is_primary)
     VALUES ($1, $2, $3, $4, $5, 'SITEMAP_PART', 'application/xml; charset=utf-8', 6, 1, sha256(convert_to('abcdef', 'UTF8')), false)`,
    [target.tenantId, yield* uuid, target.targetId, revisionId, name],
  );
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Channel Publication lifecycle: database additions',
  (suite) => {
    suite.effect('keeps a part address unique per target for ever and an artifact name path-safe and short', () =>
      Effect.scoped(
        Effect.gen(function* verifyArtifactNames() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const first = yield* world.buildRevision(target, { chunks: false });
          yield* addArtifact(world, target, first.revisionId, 'part-1.xml');
          const second = yield* world.buildRevision(target, { chunks: false });
          // The same part name in a later revision would let an old part link answer another revision's bytes.
          const reused = yield* refusalOf(addArtifact(world, target, second.revisionId, 'part-1.xml'));
          expect(reused).toEqual({ code: '23505', constraint: 'revision_artifact_part_name_uk' });
          yield* addArtifact(world, target, second.revisionId, 'part-2.xml');
          for (const name of ['../x', 'a/b', '.hidden', 'a b', `a${'b'.repeat(100)}`, '']) {
            const refused = yield* refusalOf(addArtifact(world, target, second.revisionId, name));
            expect(refused.code, name).toBe('23514');
          }
        }),
      ),
    );

    suite.effect('stores the identity representation only and bounds one stored chunk', () =>
      Effect.scoped(
        Effect.gen(function* verifyRepresentationAndChunks() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const { artifactId, revisionId } = yield* world.buildRevision(target, { chunks: false });
          const representation = yield* refusalOf(
            world.run(`UPDATE ${S}.revision_artifact SET representation = 'GZIP' WHERE id = $1`, [artifactId]),
          );
          expect(representation.code === '23514' || representation.code === '55000').toBe(true);
          const insertChunk = (number: number, bytesSql: string) =>
            world.run(
              `INSERT INTO ${S}.artifact_chunk (tenant_id, artifact_id, chunk_number, revision_id, target_id, bytes) VALUES ($1, $2, $3, $4, $5, ${bytesSql})`,
              [target.tenantId, artifactId, number, revisionId, target.targetId],
            );
          const empty = yield* refusalOf(insertChunk(0, `'\\x'::bytea`));
          expect(empty).toEqual({ code: '23514', constraint: 'artifact_chunk_size_ck' });
          const huge = yield* refusalOf(insertChunk(0, `decode(repeat('00', 1048577), 'hex')`));
          expect(huge).toEqual({ code: '23514', constraint: 'artifact_chunk_size_ck' });
          yield* insertChunk(0, `decode(repeat('61', 1048576), 'hex')`);
        }),
      ),
    );

    suite.effect('asks whether one revision may still be answered, for exactly its own target, outside any scope', () =>
      Effect.scoped(
        Effect.gen(function* verifyAdmissibility() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const other = yield* world.seedTarget('SITEMAP');
          const { revisionId } = yield* world.buildRevision(target);
          const otherRevision = yield* world.buildRevision(other);
          const ask = (key: string, revision: string) =>
            world.selectAsRuntime(
              Admissible,
              `SELECT serve, reason FROM ${S}.public_revision_admissible($1, $2::uuid)`,
              [key, revision],
            );
          expect(yield* ask(target.publicKey, revisionId)).toEqual([
            { reason: Option.some('NOT_ISSUED'), serve: false },
          ]);
          yield* world.publish(target, revisionId);
          expect(yield* ask(target.publicKey, revisionId)).toEqual([{ reason: Option.none(), serve: true }]);
          // Another target's revision under this key is not this target's document.
          expect(yield* ask(target.publicKey, otherRevision.revisionId)).toEqual([
            { reason: Option.some('NOT_ISSUED'), serve: false },
          ]);
          // A key that is malformed or unknown yields no row at all: it is not a state of any target.
          expect(yield* ask('short', revisionId)).toEqual([]);
          expect(yield* ask('f'.repeat(48), revisionId)).toEqual([]);
          const scoped = yield* refusalOf(
            world.asTenantSql(target.tenantId, `SELECT * FROM ${S}.public_revision_admissible($1, $2::uuid)`, [
              target.publicKey,
              revisionId,
            ]),
          );
          expect(scoped.code).toBe('42501');
          yield* world.withdraw(target);
          expect(yield* ask(target.publicKey, revisionId)).toEqual([
            { reason: Option.some('WITHDRAWN'), serve: false },
          ]);
        }),
      ),
    );

    suite.effect('probes the public answer of a target only inside the Tenant that owns it', () =>
      Effect.scoped(
        Effect.gen(function* verifyProbe() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const { revisionId } = yield* world.buildRevision(target);
          yield* world.publish(target, revisionId);
          const probe = (scopeTenant: string, argumentTenant: string, targetId: string) =>
            world.selectAsTenant(
              scopeTenant,
              Probe,
              `SELECT serve, reason, readable_chunks::int AS readable_chunks FROM ${S}.probe_public_serving($1, $2)`,
              [argumentTenant, targetId],
            );
          expect(yield* probe(target.tenantId, target.tenantId, target.targetId)).toEqual([
            { readable_chunks: 2, reason: 'SERVING', serve: true },
          ]);
          const foreign = yield* uuid;
          const crossed = yield* refusalOf(probe(foreign, target.tenantId, target.targetId));
          expect(crossed.code).toBe('42501');
          const unscoped = yield* refusalOf(
            world.selectAsRuntime(Probe, `SELECT * FROM ${S}.probe_public_serving($1, $2)`, [
              target.tenantId,
              target.targetId,
            ]),
          );
          expect(unscoped.code).toBe('42501');
          // A target of another Tenant is no row, even when the scope and the argument agree.
          expect(yield* probe(foreign, foreign, target.targetId)).toEqual([]);
          yield* world.withdraw(target);
          expect(yield* probe(target.tenantId, target.tenantId, target.targetId)).toEqual([
            { readable_chunks: 0, reason: 'WITHDRAWN', serve: false },
          ]);
        }),
      ),
    );
  },
);
