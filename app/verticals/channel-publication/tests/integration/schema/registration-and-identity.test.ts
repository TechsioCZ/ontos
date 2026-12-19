import { NodeCrypto } from '@effect/platform-node';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { SequenceRow, schemaWorld, refusalOf, uuid } from '../../support/schema-world.fixture.ts';

const S = '"channel_publication"';

it.layer(NodeCrypto.layer, { excludeTestServices: true })(
  'Channel Publication schema: registration and identity',
  (suite) => {
    suite.effect(
      'lets one target hold one registration scope across the Tenant and releases it only on attestation',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyClaims() {
            const world = yield* schemaWorld;
            const first = yield* world.seedTarget('HEUREKA', undefined, { registration: false });
            const rival = yield* world.seedTarget('HEUREKA', first.tenantId, { registration: false });
            const other = yield* world.seedTarget('ZBOZI', first.tenantId, { registration: false });
            const scope = { account: 'shop-account', source: 'main' };
            const [held] = yield* world.claim({ ...first, ...scope });
            const taken = yield* refusalOf(world.claim({ ...rival, ...scope }));
            expect(taken).toMatchObject({ code: '23505', constraint: 'recipient_registration_claim_scope_uk' });
            // Another format with the same account and source is another registration scope.
            yield* world.claim({ ...other, ...scope });
            const withoutAttestation = yield* refusalOf(
              world.run(
                `UPDATE ${S}.recipient_registration_claim SET state = 'RELEASED', released_at = now() WHERE tenant_id = $1 AND id = $2`,
                [first.tenantId, held?.id],
              ),
            );
            expect(withoutAttestation).toMatchObject({
              code: '23514',
              constraint: 'recipient_registration_claim_release_ck',
            });
            yield* world.run(
              `UPDATE ${S}.recipient_registration_claim SET state = 'RELEASED', released_at = now(), release_attestation_ref = 'ticket-1', attested_by_principal_id = $3 WHERE tenant_id = $1 AND id = $2`,
              [first.tenantId, held?.id, yield* uuid],
            );
            yield* world.claim({ ...rival, ...scope });
            const rewrite = yield* refusalOf(
              world.run(
                `UPDATE ${S}.recipient_registration_claim SET state = 'HELD' WHERE tenant_id = $1 AND id = $2`,
                [first.tenantId, held?.id],
              ),
            );
            expect(rewrite.code).toBe('55000');
          }),
        ),
    );

    suite.effect('refuses a second target for one context identity and a second holder of an offer key', () =>
      Effect.scoped(
        Effect.gen(function* verifyIdentity() {
          const world = yield* schemaWorld;
          const first = yield* world.seedTarget('SITEMAP');
          const duplicateIdentity = yield* refusalOf(
            world.run(
              `INSERT INTO ${S}.publication_target (tenant_id, output, storefront_app_id, storefront_application_id, channel, site_host, site_path_prefix, identity_key, public_key_digest, intent_state, activation_epoch, created_by_principal_id)
             SELECT tenant_id, output, storefront_app_id, storefront_application_id, channel, site_host, site_path_prefix, identity_key, sha256(convert_to(gen_random_uuid()::text, 'UTF8')), intent_state, activation_epoch, created_by_principal_id
             FROM ${S}.publication_target WHERE tenant_id = $1 AND id = $2`,
              [first.tenantId, first.targetId],
            ),
          );
          expect(duplicateIdentity).toMatchObject({ code: '23505', constraint: 'publication_target_identity_uk' });
          const duplicateDigest = yield* refusalOf(
            world.run(
              `INSERT INTO ${S}.publication_target (tenant_id, output, storefront_app_id, storefront_application_id, channel, site_host, site_path_prefix, identity_key, public_key_digest, intent_state, activation_epoch, created_by_principal_id)
             SELECT gen_random_uuid(), output, storefront_app_id, storefront_application_id, channel, site_host, site_path_prefix, identity_key, public_key_digest, intent_state, activation_epoch, created_by_principal_id
             FROM ${S}.publication_target WHERE tenant_id = $1 AND id = $2`,
              [first.tenantId, first.targetId],
            ),
          );
          expect(duplicateDigest).toMatchObject({
            code: '23505',
            constraint: 'publication_target_public_key_digest_uk',
          });

          // Two formats of one comparison-shop account share the account namespace; another account has its own.
          const feed = yield* world.seedTarget('HEUREKA', first.tenantId, { account: 'shop-account' });
          const rival = yield* world.seedTarget('ZBOZI', first.tenantId, { account: 'shop-account' });
          const apart = yield* world.seedTarget('ZBOZI', first.tenantId, { account: 'account-b' });
          const item = Effect.fnUntraced(function* item(target: typeof feed, key: string) {
            const id = yield* uuid;
            yield* world.run(
              `INSERT INTO ${S}.publication_item (tenant_id, id, target_id, identity_key, kind) VALUES ($1, $2, $3, $4, 'OFFER')`,
              [target.tenantId, id, target.targetId, key],
            );
            return id;
          });
          const offerKey = (target: typeof feed, itemId: string, namespace: string) =>
            world.run(
              `INSERT INTO ${S}.recipient_offer_key (tenant_id, target_id, item_id, namespace, external_id) VALUES ($1, $2, $3, $4, 'SKU-1')`,
              [target.tenantId, target.targetId, itemId, namespace],
            );
          yield* offerKey(feed, yield* item(feed, 'offer-a'), 'shop-account');
          const taken = yield* refusalOf(offerKey(rival, yield* item(rival, 'offer-b'), 'shop-account'));
          expect(taken).toMatchObject({ code: '23505', constraint: 'recipient_offer_key_namespace_uk' });
          yield* offerKey(apart, yield* item(apart, 'offer-c'), 'account-b');
          const sameItemKeyTwice = yield* refusalOf(
            world.run(
              `INSERT INTO ${S}.publication_item (tenant_id, target_id, identity_key, kind) VALUES ($1, $2, 'offer-a', 'OFFER')`,
              [feed.tenantId, feed.targetId],
            ),
          );
          expect(sameItemKeyTwice).toMatchObject({ code: '23505', constraint: 'publication_item_identity_uk' });
        }),
      ),
    );

    suite.effect(
      'keeps a target context and identity fixed and its intent and counters moving forward only (55000)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifyTransitions() {
            const world = yield* schemaWorld;
            const feed = yield* world.seedTarget('HEUREKA');
            const update = (assignment: string) =>
              refusalOf(
                world.run(`UPDATE ${S}.publication_target SET ${assignment} WHERE tenant_id = $1 AND id = $2`, [
                  feed.tenantId,
                  feed.targetId,
                ]),
              );
            const refusals = yield* Effect.all([
              update(`market_id = 'other'`),
              update(`identity_key = 'another'`),
              update(`activation_epoch = 5`),
              update(`intent_state = 'NEVER_ACTIVATED', activation_epoch = 0`),
            ]);
            expect(refusals.map((refusal) => refusal.code)).toEqual(['55000', '55000', '55000', '55000']);
            yield* world.withdraw(feed);
            const skipped = yield* update(`intent_state = 'ACTIVE', activation_epoch = 3`);
            expect(skipped.code).toBe('55000');
            // The next epoch alone is not enough: the event that records the recovery is written first.
            const unrecorded = yield* update(`intent_state = 'ACTIVE', activation_epoch = 2`);
            expect(unrecorded.code).toBe('55000');
            yield* world.activate(feed, 'RECOVERED');
            const backward = yield* update(`activation_epoch = 1, intent_state = 'ACTIVE'`);
            expect(backward.code).toBe('55000');
          }),
        ),
    );

    suite.effect(
      'refuses a sequence that is not the next one of the target, so two writers never share one (55000)',
      () =>
        Effect.scoped(
          Effect.gen(function* verifySequences() {
            const world = yield* schemaWorld;
            const target = yield* world.seedTarget('SITEMAP');
            const invalidate = (sequence: number, key: string) =>
              world.run(
                `INSERT INTO ${S}.invalidation (tenant_id, target_id, sequence, reason, observed_at, business_intent_key) VALUES ($1, $2, $3, 'OWNER_SIGNAL', now(), $4)`,
                [target.tenantId, target.targetId, sequence, key],
              );
            yield* invalidate(1, `i-${target.targetId}-1`);
            const skipped = yield* refusalOf(invalidate(3, `i-${target.targetId}-3`));
            const repeated = yield* refusalOf(invalidate(1, `i-${target.targetId}-1b`));
            expect([skipped.code, repeated.code]).toEqual(['55000', '55000']);
            const counter = yield* world.select(
              SequenceRow,
              `SELECT invalidation_sequence::int FROM ${S}.publication_target WHERE tenant_id = $1 AND id = $2`,
              [target.tenantId, target.targetId],
            );
            expect(counter[0]?.invalidation_sequence).toBe(1);
            const first = yield* world.startAttempt(target);
            expect(first.generationSequence).toBe(1);
            const second = yield* refusalOf(world.startAttempt(target));
            // One attempt is in flight per target: the unique index answers before the sequence is considered.
            expect(second.code).toBe('23505');
          }),
        ),
    );
  },
);
