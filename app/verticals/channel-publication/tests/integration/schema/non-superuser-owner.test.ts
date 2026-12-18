import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { scratchDatabaseWith } from '../../support/scratch-database.fixture.ts';
import { schemaWorldOver } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';

const S = '"channel_publication"';

const Owner = Schema.Struct({ bypass: Schema.Boolean, name: Schema.String, super: Schema.Boolean });
const Found = Schema.Struct({ reason: Schema.String, serve: Schema.Boolean });
const ChunkText = Schema.Struct({ text: Schema.String });
const Admissible = Schema.Struct({ reason: Schema.String, serve: Schema.Boolean });
const Probe = Schema.Struct({ readable_chunks: Schema.Number, reason: Schema.String, serve: Schema.Boolean });

/*
 * The other schema tests migrate as the environment's owner, a superuser that reads every row whatever a policy says, so
 * they prove what the public routines answer and not that the owner's own SELECT policies carry them. This file migrates
 * as a role that is not a superuser and does not bypass row-level security: the tables, the SECURITY DEFINER routines and
 * the SELECT and restore-write policies `TO` the owner then belong to it, and the routines answer only because those policies let
 * their owner read. The control drops one policy and requires the routine to lose the document, so the first answer is
 * the policy's and not a privilege the owner happens to hold.
 */
it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Channel Publication schema: public routines under an owner that respects row-level security',
  (suite) => {
    suite.effect(
      'serves, probes and checks admissibility through the owner policies, and loses the document without one',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyUnderOwnerPolicies() {
            const world = schemaWorldOver(yield* scratchDatabaseWith({ nonSuperuserOwner: true }));
            const [owner] = yield* world.select(
              Owner,
              `SELECT pg_get_userbyid(c.relowner)::text AS name, r.rolsuper AS super, r.rolbypassrls AS bypass
                 FROM pg_class AS c JOIN pg_roles AS r ON r.oid = c.relowner
                WHERE c.oid = '${S}.publication_target'::regclass`,
            );
            expect(owner?.super).toBe(false);
            expect(owner?.bypass).toBe(false);

            const target: SeededTarget = yield* world.seedTarget('SITEMAP');
            const revision = yield* world.buildRevision(target);
            yield* world.publish(target, revision.revisionId);

            const find = () =>
              world.selectAsRuntime(
                Found,
                `SELECT serve, coalesce(reason, '') AS reason FROM ${S}.find_public_document($1, NULL)`,
                [target.publicKey],
              );
            expect(yield* find()).toEqual([{ reason: '', serve: true }]);
            const chunks = yield* world.selectAsRuntime(
              ChunkText,
              `SELECT convert_from(bytes, 'UTF8') AS text FROM ${S}.read_public_document_chunk($1, $2, $3, 0)`,
              [target.publicKey, revision.revisionId, revision.artifactId],
            );
            expect(chunks).toEqual([{ text: 'abc' }]);
            expect(
              yield* world.selectAsRuntime(
                Admissible,
                `SELECT serve, coalesce(reason, '') AS reason FROM ${S}.public_revision_admissible($1, $2)`,
                [target.publicKey, revision.revisionId],
              ),
            ).toEqual([{ reason: '', serve: true }]);
            expect(
              yield* world.selectAsTenant(
                target.tenantId,
                Probe,
                `SELECT serve, reason, readable_chunks::int AS readable_chunks FROM ${S}.probe_public_serving($1, $2)`,
                [target.tenantId, target.targetId],
              ),
            ).toEqual([{ readable_chunks: 2, reason: 'SERVING', serve: true }]);

            // Control: without the owner's policy on the target table, the routine owner sees no target at all.
            yield* world.run(`DROP POLICY publication_target_public_routines_select ON ${S}.publication_target`);
            expect(yield* find()).toEqual([]);
          }),
        ),
    );
  },
);
