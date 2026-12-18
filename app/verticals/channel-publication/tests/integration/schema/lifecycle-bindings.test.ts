import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { canonicalKey } from '../../../src/domain/identifiers.ts';
import { Count, schemaWorld, refusalOf, uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';

const S = '"channel_publication"';
type World = Effect.Success<typeof schemaWorld>;

const Reasons = Schema.Struct({ reasons: Schema.Array(Schema.String) });
const Key = Schema.Struct({ key: Schema.String });

/** The reasons the database states for publishing a revision, read as the runtime role would read them. */
const reasonsFor = Effect.fnUntraced(function* reasonsFor(world: World, target: SeededTarget, revisionId: string) {
  const [row] = yield* world.selectAsTenant(
    target.tenantId,
    Reasons,
    `SELECT ${S}.switch_refusals($1, $2, $3, NULL) AS reasons`,
    [target.tenantId, target.targetId, revisionId],
  );
  return [...(row?.reasons ?? [])];
});

const offerItem = Effect.fnUntraced(function* offerItem(world: World, target: SeededTarget, kind = 'OFFER') {
  const id = yield* uuid;
  yield* world.run(
    `INSERT INTO ${S}.publication_item (tenant_id, id, target_id, identity_key, kind) VALUES ($1, $2, $3, $4, $5)`,
    [target.tenantId, id, target.targetId, `item-${id}`, kind],
  );
  return id;
});

const offerKey = (world: World, target: SeededTarget, itemId: string, namespace: string) =>
  world.asTenantSql(
    target.tenantId,
    `INSERT INTO ${S}.recipient_offer_key (tenant_id, target_id, item_id, namespace, external_id) VALUES ($1, $2, $3, $4, 'SKU-1')`,
    [target.tenantId, target.targetId, itemId, namespace],
  );

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Channel Publication schema: what the database binds beyond the rows',
  (suite) => {
    suite.effect('lets the runtime role, and only a role that respects row-level security, publish a revision', () =>
      Effect.scoped(
        Effect.gen(function* verifyRuntimePublication() {
          const world = yield* schemaWorld;
          const [role] = yield* world.selectAsRuntime(
            Schema.Struct({ bypass: Schema.Boolean, name: Schema.String, super: Schema.Boolean }),
            `SELECT current_user::text AS name, rolsuper AS super, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user`,
          );
          expect(role).toEqual({ bypass: false, name: 'ontos_runtime', super: false });
          const target = yield* world.seedTarget('SITEMAP');
          const revision = yield* world.buildRevision(target);
          expect(yield* reasonsFor(world, target, revision.revisionId)).toEqual([]);
          // The pointer trigger calls the function as the runtime role, so the grant is what lets this succeed.
          yield* world.publish(target, revision.revisionId);
          const [pointer] = yield* world.selectAsTenant(
            target.tenantId,
            Count,
            `SELECT count(*)::int AS n FROM ${S}.published_revision WHERE revision_id = $1`,
            [revision.revisionId],
          );
          expect(pointer?.n).toBe(1);
        }),
      ),
    );

    suite.effect('refuses to issue a revision whose bytes are not the complete, declared set', () =>
      Effect.scoped(
        Effect.gen(function* verifyArtifactsComplete() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const cases = [
            yield* world.buildRevision(target, { artifact: false }),
            yield* world.buildRevision(target, { chunks: false }),
          ];
          for (const revision of cases) {
            expect(yield* reasonsFor(world, target, revision.revisionId)).toEqual(['ARTIFACTS_INCOMPLETE']);
            const refused = yield* refusalOf(world.publish(target, revision.revisionId));
            expect(refused.code).toBe('55000');
          }
        }),
      ),
    );

    suite.effect(
      'refuses a declared count the stored chunks do not meet and a declared length they do not add up to',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyDeclaredSet() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const missing = yield* world.buildRevision(target, {
              chunks: false,
              declared: { byteLength: 6, chunkCount: 3 },
            });
            yield* world.addChunks(target, missing.revisionId, missing.artifactId);
            expect(yield* reasonsFor(world, target, missing.revisionId)).toEqual(['ARTIFACTS_INCOMPLETE']);
            yield* world.run(`DELETE FROM ${S}.artifact_chunk WHERE tenant_id = $1 AND revision_id = $2`, [
              target.tenantId,
              missing.revisionId,
            ]);
            const wrongLength = yield* world.buildRevision(target, {
              chunks: false,
              declared: { byteLength: 7, chunkCount: 2 },
            });
            yield* world.addChunks(target, wrongLength.revisionId, wrongLength.artifactId);
            expect(yield* reasonsFor(world, target, wrongLength.revisionId)).toEqual(['ARTIFACTS_INCOMPLETE']);
          }),
        ),
    );

    suite.effect(
      'closes the bytes, the artifacts and the evidence of an issued revision, and binds evidence to its attempt',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyClosedRevision() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const revision = yield* world.buildRevision(target);
            const foreign = yield* world
              .startAttempt(target)
              .pipe(Effect.flatMap((basis) => world.evidence(target, basis.attemptId, 'COMPLETE')));
            const foreignLink = yield* refusalOf(
              world.run(
                `INSERT INTO ${S}.revision_evidence (tenant_id, revision_id, evidence_id) VALUES ($1, $2, $3)`,
                [target.tenantId, revision.revisionId, foreign],
              ),
            );
            expect(foreignLink.code).toBe('55000');

            yield* world.publish(target, revision.revisionId);
            const lateChunk = yield* refusalOf(
              world.run(
                `INSERT INTO ${S}.artifact_chunk (tenant_id, artifact_id, chunk_number, revision_id, target_id, bytes) VALUES ($1, $2, 1, $3, $4, '\\x00')`,
                [target.tenantId, revision.artifactId, revision.revisionId, target.targetId],
              ),
            );
            const lateArtifact = yield* refusalOf(
              world.run(
                `INSERT INTO ${S}.revision_artifact (tenant_id, target_id, revision_id, name, kind, content_type, byte_length, chunk_count, sha256, is_primary)
               VALUES ($1, $2, $3, 'part-1.xml', 'SITEMAP_PART', 'application/xml; charset=utf-8', 1, 1, sha256('x'::bytea), false)`,
                [target.tenantId, target.targetId, revision.revisionId],
              ),
            );
            expect([lateChunk.code, lateArtifact.code]).toEqual(['55000', '55000']);
          }),
        ),
    );

    suite.effect('refuses a chunk beyond the declared count and two candidates holding bytes at once', () =>
      Effect.scoped(
        Effect.gen(function* verifyChunkBounds() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const candidate = yield* world.buildRevision(target);
          const beyond = yield* refusalOf(
            world.run(
              `INSERT INTO ${S}.artifact_chunk (tenant_id, artifact_id, chunk_number, revision_id, target_id, bytes) VALUES ($1, $2, 2, $3, $4, '\\x00')`,
              [target.tenantId, candidate.artifactId, candidate.revisionId, target.targetId],
            ),
          );
          expect(beyond.code).toBe('55000');
        }),
      ),
    );

    suite.effect('serializes two writers of chunks for one target, so only one candidate ever holds bytes', () =>
      Effect.scoped(
        Effect.gen(function* verifyChunkRace() {
          const world = yield* schemaWorld;
          const target = yield* world.seedTarget('SITEMAP');
          const first = yield* world.buildRevision(target, { chunks: false });
          const second = yield* world.buildRevision(target, { chunks: false });
          const insert = (revision: typeof first) =>
            world.admin.unsafe(
              `INSERT INTO ${S}.artifact_chunk (tenant_id, artifact_id, chunk_number, revision_id, target_id, bytes) VALUES ($1, $2, 0, $3, $4, '\\x61')`,
              [target.tenantId, revision.artifactId, revision.revisionId, target.targetId],
            );
          const holder = world.admin.withTransaction(
            Effect.flatMap(insert(first), () => world.admin.unsafe('SELECT pg_sleep(0.8)')),
          );
          const rival = world.admin
            .unsafe('SELECT pg_sleep(0.2)')
            .pipe(Effect.flatMap(() => refusalOf(insert(second))));
          const [, refusal] = yield* Effect.all([holder, rival], { concurrency: 2 });
          // Without the target lock the rival would pass its check beside the uncommitted holder and succeed.
          expect(refusal.code).toBe('55000');
        }),
      ),
    );

    suite.effect(
      'binds a withdrawal and an event to the epoch of their target and every transition to its record',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyEpochBinding() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const withdrawalOf = (epoch: number) =>
              refusalOf(
                world.run(
                  `INSERT INTO ${S}.withdrawal (tenant_id, target_id, activation_epoch, business_intent_key) VALUES ($1, $2, $3, $4)`,
                  [target.tenantId, target.targetId, epoch, `w-${epoch}-${target.targetId}`],
                ),
              );
            expect((yield* withdrawalOf(7)).code).toBe('55000');
            const wrongEvent = yield* refusalOf(world.intentEvent(target, 'WITHDRAWN', 7));
            expect(wrongEvent.code).toBe('55000');
            const wrongActivation = yield* refusalOf(world.intentEvent(target, 'ACTIVATED', 5));
            expect(wrongActivation.code).toBe('55000');

            const unrecorded = yield* refusalOf(
              world.run(
                `UPDATE ${S}.publication_target SET intent_state = 'WITHDRAWN' WHERE tenant_id = $1 AND id = $2`,
                [target.tenantId, target.targetId],
              ),
            );
            expect(unrecorded.code).toBe('55000');
            yield* world.withdraw(target);
            const recoveredWithoutEvent = yield* refusalOf(
              world.run(
                `UPDATE ${S}.publication_target SET intent_state = 'ACTIVE', activation_epoch = 2 WHERE tenant_id = $1 AND id = $2`,
                [target.tenantId, target.targetId],
              ),
            );
            expect(recoveredWithoutEvent.code).toBe('55000');
            // Recorded first, the same recovery is allowed; a withdrawal of the older epoch can no longer be recorded.
            expect(yield* world.activate(target, 'RECOVERED')).toBe(2);
            expect((yield* withdrawalOf(1)).code).toBe('55000');
          }),
        ),
    );

    suite.effect('activates a feed only while its registration is held', () =>
      Effect.scoped(
        Effect.gen(function* verifyFeedActivation() {
          const world = yield* schemaWorld;
          const feed = yield* world.seedTarget('HEUREKA', undefined, { registration: false });
          yield* world.intentEvent(feed, 'ACTIVATED', 1);
          const unregistered = yield* refusalOf(
            world.run(
              `UPDATE ${S}.publication_target SET intent_state = 'ACTIVE', activation_epoch = 1 WHERE tenant_id = $1 AND id = $2`,
              [feed.tenantId, feed.targetId],
            ),
          );
          expect(unregistered.code).toBe('55000');
          yield* world.claim(feed);
          yield* world.run(
            `UPDATE ${S}.publication_target SET intent_state = 'ACTIVE', activation_epoch = 1 WHERE tenant_id = $1 AND id = $2`,
            [feed.tenantId, feed.targetId],
          );
        }),
      ),
    );

    suite.effect(
      'lets a withdrawal in flight win against a switch that started after it, never leaving a pointer on it',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyWithdrawalRace() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const candidate = yield* world.buildRevision(target);
            const withdrawing = world.admin.withTransaction(
              Effect.gen(function* withdrawSlowly() {
                yield* world.intentEvent(target, 'WITHDRAWN', 1);
                yield* world.run(
                  `INSERT INTO ${S}.withdrawal (tenant_id, target_id, activation_epoch, business_intent_key) VALUES ($1, $2, 1, $3)`,
                  [target.tenantId, target.targetId, `race-${target.targetId}`],
                );
                yield* world.run(
                  `UPDATE ${S}.publication_target SET intent_state = 'WITHDRAWN' WHERE tenant_id = $1 AND id = $2`,
                  [target.tenantId, target.targetId],
                );
                yield* world.admin.unsafe('SELECT pg_sleep(0.9)');
              }),
            );
            const switching = world.admin
              .unsafe('SELECT pg_sleep(0.3)')
              .pipe(Effect.flatMap(() => refusalOf(world.publish(target, candidate.revisionId))));
            const [, refusal] = yield* Effect.all([withdrawing, switching], { concurrency: 2 });
            // Without the lock the switch would not see the uncommitted withdrawal and would commit a pointer.
            expect(refusal.code).toBe('55000');
            const pointers = yield* world.select(
              Count,
              `SELECT count(*)::int AS n FROM ${S}.published_revision WHERE target_id = $1`,
              [target.targetId],
            );
            expect(pointers[0]?.n).toBe(0);
          }),
        ),
    );

    suite.effect(
      'keeps one sitemap target per site scope in a Tenant, and lets another Tenant hold the same scope',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyScopes() {
            const world = yield* schemaWorld;
            const scope = { applicationId: yield* uuid, siteHost: 'shared.obchod.cz' };
            const first = yield* world.seedTarget('SITEMAP', undefined, scope);
            const duplicate = yield* refusalOf(world.seedTarget('SITEMAP', first.tenantId, scope));
            expect(duplicate).toMatchObject({ code: '23505', constraint: 'publication_target_sitemap_scope_uk' });
            const otherTenant = yield* world.seedTarget('SITEMAP', undefined, scope);
            expect(otherTenant.tenantId).not.toBe(first.tenantId);
          }),
        ),
    );

    suite.effect('gives two feeds of one context one target, whatever their identity text says', () =>
      Effect.scoped(
        Effect.gen(function* verifyFeedScope() {
          const world = yield* schemaWorld;
          const feed = yield* world.seedTarget('ZBOZI', undefined, { registration: false });
          const copy = yield* refusalOf(
            world.run(
              `INSERT INTO ${S}.publication_target (tenant_id, output, storefront_app_id, storefront_application_id, channel, language, selling_legal_entity_id, market_id, currency, identity_key, public_key_digest, intent_state, activation_epoch, created_by_principal_id)
               SELECT tenant_id, output, storefront_app_id, storefront_application_id, channel, language, selling_legal_entity_id, market_id, currency, 'another-key', sha256(convert_to(gen_random_uuid()::text, 'UTF8')), intent_state, activation_epoch, created_by_principal_id
               FROM ${S}.publication_target WHERE tenant_id = $1 AND id = $2`,
              [feed.tenantId, feed.targetId],
            ),
          );
          expect(copy).toMatchObject({ code: '23505', constraint: 'publication_target_feed_scope_uk' });
        }),
      ),
    );

    suite.effect(
      'holds an offer key only for an offer item, under a held registration, in that registration namespace',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyOfferKeys() {
            const world = yield* schemaWorld;
            const heureka = yield* world.seedTarget('HEUREKA', undefined, { account: 'shop-account' });
            const routeItem = yield* offerItem(world, heureka, 'ROUTE');
            const routeKey = yield* refusalOf(offerKey(world, heureka, routeItem, canonicalKey('shop-account')));
            expect(routeKey.code).toBe('55000');
            const item = yield* offerItem(world, heureka);
            const foreignNamespace = yield* refusalOf(offerKey(world, heureka, item, canonicalKey('another-account')));
            expect(foreignNamespace.code).toBe('55000');
            yield* offerKey(world, heureka, item, canonicalKey('shop-account'));

            // Google pairs the account, the language and the feed label.
            const google = yield* world.seedTarget('GOOGLE_MERCHANT', undefined, { account: 'g|account' });
            const googleItem = yield* offerItem(world, google);
            const accountOnly = yield* refusalOf(offerKey(world, google, googleItem, canonicalKey('g|account')));
            expect(accountOnly.code).toBe('55000');
            yield* offerKey(world, google, googleItem, canonicalKey('g|account', 'cs', 'CZ'));

            const unregistered = yield* world.seedTarget('ZBOZI', undefined, { registration: false });
            const unregisteredItem = yield* offerItem(world, unregistered);
            const noClaim = yield* refusalOf(offerKey(world, unregistered, unregisteredItem, canonicalKey('x')));
            expect(noClaim.code).toBe('55000');
          }),
        ),
    );

    suite.effect('computes the canonical key in SQL exactly as the domain does', () =>
      Effect.scoped(
        Effect.gen(function* verifyCanonicalKey() {
          const world = yield* schemaWorld;
          const samples = [
            ['plain', 'cs', 'CZ'],
            ['a|b', 'c%d', ''],
            ["!'()*~-_.", 'a b', 'ž ě š č'],
            ['日本語', 'emoji 😀', 'tab\tnew\nline'],
            ['/', '?', '#', '&', '=', '+', ',', ';', ':', '@', '$'],
          ];
          for (const components of samples) {
            const [row] = yield* world.selectAsRuntime(Key, `SELECT ${S}.canonical_key($1::text[]) AS key`, [
              components,
            ]);
            expect(row?.key).toBe(canonicalKey(...components));
          }
        }),
      ),
    );
  },
);
