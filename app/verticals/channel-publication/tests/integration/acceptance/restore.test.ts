import { NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  acceptanceServices,
  activate,
  activeFeed,
  buildersOver,
  createSitemap,
  deactivate,
  documentPath,
  heldBuild,
  heldRun,
  makeAcceptanceWorld,
  newApplication,
  ownerInputs,
  page,
  partNamesOf,
  partPath,
  refresh,
  requestRefresh,
  serve,
  setExclusion,
  siteOf,
  stateOf,
  workerRun,
} from '../../support/acceptance-world.fixture.ts';
import { PublicationRevisionIdSchema } from '../../../src/domain/identifiers.ts';
import type { Download } from '../../support/acceptance-world.fixture.ts';
import { backupOf } from '../../support/backup.fixture.ts';
import { offer, selectionOf, uuid as selectionId } from '../../support/feed-world.fixture.ts';
import { holdText, restoreHoldOf, switchableRestoreHold } from '../../support/restore-hold.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { homepage, product } from '../../support/sitemap-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * Acceptance of #1747 and #2244 for the D27 layer: a backup of the whole database taken with `pg_dump` and restored with
 * `pg_restore` after a later exclusion, a later withdrawal and a later revocation of an owner, under the deployment's
 * restore hold (the runbook's procedure: the hold is stated before the restore and lifted with a reference after the
 * operator's checks). Work of an earlier activation that finishes late. Test owners and the test-owned serving
 * boundary; no deployed environment. The hold is stated by the double of the deployment's boot-time key; what it
 * answers at each step is the question the production hold answers.
 */

const red = selectionOf({ variantId: selectionId(11) });
const blue = selectionOf({ variantId: selectionId(12) });
const named = (name: string, selection: typeof red) =>
  offer(selection, {
    address: `https://obchod.cz/p/${name}`,
    description: { brandName: 'Acme', name },
  });
const facts = { offers: [named('red-offer', red), named('blue-offer', blue)] };

const issuedFeed = Effect.fnUntraced(function* issuedFeed() {
  const world = yield* makeAcceptanceWorld;
  const target = yield* activeFeed(world, {
    account: yield* uuid,
    application: yield* newApplication,
    output: 'HEUREKA',
    sellingLegalEntityId: yield* uuid,
    tenantId: yield* uuid,
  });
  expect((yield* refresh(world, target, facts)).outcome).toBe('ISSUED');
  return { target, world };
});

const Count = Schema.Struct({ n: Schema.Number });

/** How many revisions of the target were ever issued: what an attempt that issues nothing leaves unchanged. */
const issuedCount = (world: { readonly select: LifecycleWorld['select'] }, target: SeededTarget) =>
  world
    .select(Count, 'SELECT count(*)::int AS n FROM "channel_publication".issuance WHERE target_id = $1', [
      target.targetId,
    ])
    .pipe(Effect.map(([row]) => row?.n));

const Pointer = Schema.Struct({ revisionId: PublicationRevisionIdSchema });

/** The revision the target's public pointer names: what an attempt that issues nothing leaves where it was. */
const pointerOf = (world: { readonly select: LifecycleWorld['select'] }, target: SeededTarget) =>
  world
    .select(
      Pointer,
      'SELECT revision_id::text AS "revisionId" FROM "channel_publication".published_revision WHERE target_id = $1',
      [target.targetId],
    )
    .pipe(Effect.map(([row]) => row?.revisionId));

/** Runbook steps 5 and 6, before the scheduler has had a chance to run. */
const afterLift = Effect.fnUntraced(function* afterLift(
  restored: LifecycleWorld,
  target: SeededTarget,
  original: Download,
) {
  const { etag } = original.headers;
  if (etag === undefined) {
    return yield* Effect.die('Missing validator on the original feed');
  }
  const restoreHold = restoreHoldOf(JSON.stringify([{ reconciliationRef: 'fixture-2376', tenantId: target.tenantId }]));
  const { download } = yield* serve(restored, { restoreHold });
  const path = documentPath(target);
  const ordinary = yield* download(path);
  const conditional = yield* download(path, { 'if-none-match': etag });
  return {
    download,
    responses: {
      conditional: [conditional.status, conditional.headers['cache-control']],
      ordinary: [ordinary.status, ordinary.headers['cache-control']],
      servedBackup: Buffer.from(ordinary.bytes).equals(original.bytes),
    },
    restoreHold,
  };
});

/** What a restored database does while its Tenant is held: nothing is answered, built or issued for it. */
const heldDuringRestore = Effect.fnUntraced(function* heldDuringRestore(
  restored: LifecycleWorld,
  target: SeededTarget,
  etag: string,
) {
  const hold = restoreHoldOf(holdText(target.tenantId));
  const held = yield* serve(restored, { restoreHold: hold });
  const refused = yield* held.download(documentPath(target), { 'if-none-match': etag });
  expect([refused.status, refused.headers['cache-control']]).toEqual([503, 'no-store']);
  expect(refused.text).not.toContain('offer');
  const before = yield* issuedCount(restored, target);
  yield* requestRefresh(restored, target);
  const run = yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)), { restoreHold: hold });
  expect(run.outcome).toBe('HELD_RESTORE');
  expect(yield* issuedCount(restored, target)).toBe(before);
  return { held, hold };
});

it.layer(Layer.merge(Layer.mergeAll(NodeServices.layer, acceptanceServices), standInDatabaseClock), {
  excludeTestServices: true,
})(
  'acceptance #1747, #2244: a restored backup under the restore hold and late work of an earlier activation',
  (suite) => {
    suite.effect(
      '#2376, open decision: a lift with no reapplied change serves the restored feed until the next issue',
      () =>
        Effect.scoped(
          Effect.gen(function* beforeFirstIssue() {
            const { target, world } = yield* issuedFeed();
            const path = documentPath(target);
            const { download } = yield* serve(world);
            const original = yield* download(path);
            expect(original.status).toBe(200);
            expect(original.text).toContain('blue-offer');
            const conditional = { 'if-none-match': original.headers['etag'] ?? '' };
            expect((yield* download(path, conditional)).status).toBe(304);
            const pointer = yield* pointerOf(world, target);
            expect(pointer).toBeDefined();
            const restore = yield* backupOf(world);
            const restored = yield* restore;
            const held = yield* serve(restored, { restoreHold: restoreHoldOf(holdText(target.tenantId)) });
            expect((yield* held.download(path)).status).toBe(503);
            expect((yield* held.download(path, conditional)).status).toBe(503);

            const lifted = yield* afterLift(restored, target, original);
            expect(yield* pointerOf(restored, target)).toBe(pointer);
            expect(yield* issuedCount(restored, target)).toBe(1);
            const fresh = yield* refresh(restored, target, facts, { restoreHold: lifted.restoreHold });
            expect(fresh.outcome).toBe('ISSUED');
            expect(yield* pointerOf(restored, target)).not.toBe(pointer);
            expect((yield* lifted.download(path)).status).toBe(200);
            // Records what happens today, not an accepted outcome: whether the restored revision may be served between the
            // lift and the next issue is an open owner decision (docs/runbooks/channel-publication-restore.md).
            expect(lifted.responses).toEqual({
              conditional: [304, 'no-cache'],
              ordinary: [200, 'no-cache'],
              servedBackup: true,
            });
          }),
        ),
      { timeout: 180_000 },
    );

    suite.effect(
      'a backup older than an exclusion is not served or rebuilt while held, and issues from the owners after the lift',
      () =>
        Effect.scoped(
          Effect.gen(function* olderThanExclusion() {
            const { target, world } = yield* issuedFeed();
            const { download } = yield* serve(world);
            const backedUp = yield* download(documentPath(target));
            const restore = yield* backupOf(world);
            yield* setExclusion(world, target, blue, true);
            expect((yield* refresh(world, target, facts)).outcome).toBe('ISSUED');
            expect((yield* download(documentPath(target))).text).not.toContain('blue-offer');

            const restored = yield* restore;
            // The restored copy is the older state; the same owners' facts would issue it again without the hold.
            const { held, hold } = yield* heldDuringRestore(restored, target, backedUp.headers['etag'] ?? '');
            // The operator applies the exclusion again through the Action: that is not blocked, and issues nothing.
            yield* setExclusion(restored, target, blue, true);
            yield* requestRefresh(restored, target);
            const stillHeld = yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)), {
              restoreHold: hold,
            });
            expect(stillHeld.outcome).toBe('HELD_RESTORE');
            expect((yield* held.download(documentPath(target))).status).toBe(503);

            // Lifted: the next build is from the owners' facts and the exclusion applied again.
            const lifted = yield* afterLift(restored, target, backedUp);
            const run = yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)), {
              restoreHold: lifted.restoreHold,
            });
            expect(run.outcome).toBe('ISSUED');
            const recovered = yield* lifted.download(documentPath(target));
            expect(recovered.status).toBe(200);
            expect(recovered.text).toContain('red-offer');
            expect(recovered.text).not.toContain('blue-offer');
            expect(lifted.responses).toEqual({
              conditional: [503, 'no-store'],
              ordinary: [503, 'no-store'],
              servedBackup: false,
            });
          }),
        ),
      { timeout: 180_000 },
    );

    suite.effect(
      'a backup older than an exclusion with unchanged sources issues nothing while held, and the exclusion survives the lift',
      () =>
        Effect.scoped(
          Effect.gen(function* unchangedSources() {
            const { target, world } = yield* issuedFeed();
            const restore = yield* backupOf(world);
            // After the backup the Tenant excludes one item; the owners' facts do not change at all.
            yield* setExclusion(world, target, blue, true);
            expect((yield* refresh(world, target, facts)).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const current = yield* download(documentPath(target));
            expect(current.text).not.toContain('blue-offer');

            const restored = yield* restore;
            const { held, hold } = yield* heldDuringRestore(restored, target, '');
            // The same build twice while held: nothing is issued, whatever the facts say.
            const again = yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)), {
              restoreHold: hold,
            });
            expect(again.outcome).toBe('HELD_RESTORE');
            expect((yield* held.download(documentPath(target))).status).toBe(503);
            // The operator finds the exclusion missing and applies it again; the lift then builds without it.
            yield* setExclusion(restored, target, blue, true);
            yield* requestRefresh(restored, target);
            expect((yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)))).outcome).toBe(
              'ISSUED',
            );
            const rebuilt = yield* (yield* serve(restored)).download(documentPath(target));
            expect(rebuilt.text).toContain('red-offer');
            expect(rebuilt.text).not.toContain('blue-offer');
          }),
        ),
      { timeout: 180_000 },
    );

    suite.effect(
      'a backup older than a withdrawal is not served while held, the withdrawal is not blocked, and a new activation issues after the lift',
      () =>
        Effect.scoped(
          Effect.gen(function* olderThanWithdrawal() {
            const { target, world } = yield* issuedFeed();
            const { download } = yield* serve(world);
            const backedUp = yield* download(documentPath(target));
            const restore = yield* backupOf(world);
            expect((yield* deactivate(world, target)).outcome).toBe('WITHDRAWN');
            expect((yield* download(documentPath(target))).status).toBe(404);

            const restored = yield* restore;
            const { held, hold } = yield* heldDuringRestore(restored, target, backedUp.headers['etag'] ?? '');
            // The withdrawal applied again through its Action while the Tenant is held: it is never blocked,
            // and what a withdrawn target answers is the same under the hold.
            expect((yield* deactivate(restored, target)).outcome).toBe('WITHDRAWN');
            expect((yield* held.download(documentPath(target))).status).toBe(404);
            expect((yield* afterLift(restored, target, backedUp)).responses).toEqual({
              conditional: [404, 'no-store'],
              ordinary: [404, 'no-store'],
              servedBackup: false,
            });
            const issuedBefore = yield* issuedCount(restored, target);

            // The lift alone brings nothing back: the target stays withdrawn and nothing is issued for it.
            const unhold = yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)));
            expect(unhold.outcome).not.toBe('ISSUED');
            expect(yield* issuedCount(restored, target)).toBe(issuedBefore);
            expect((yield* (yield* serve(restored)).download(documentPath(target))).status).toBe(404);

            // A new authorized intent: the activation is held back too, until the lift builds it fresh.
            yield* activate(restored, target);
            yield* requestRefresh(restored, target);
            const heldBuilding = yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)), {
              restoreHold: hold,
            });
            expect(heldBuilding.outcome).toBe('HELD_RESTORE');
            expect(yield* issuedCount(restored, target)).toBe(issuedBefore);
            expect((yield* held.download(documentPath(target))).status).toBe(503);
            const fresh = yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)));
            expect(fresh.outcome).toBe('ISSUED');
            const served = yield* (yield* serve(restored)).download(documentPath(target));
            expect(served.status).toBe(200);
            expect(served.text).toContain('red-offer');
          }),
        ),
      { timeout: 180_000 },
    );

    suite.effect(
      'a hold that cannot be read holds every Tenant, and a lifted entry releases only its own',
      () =>
        Effect.scoped(
          Effect.gen(function* unreadableHold() {
            const { target, world } = yield* issuedFeed();
            const restore = yield* backupOf(world);
            const restored = yield* restore;
            const before = yield* issuedCount(restored, target);
            const other = '00000000-0000-4000-8000-0000000000aa';
            const reconciled = `[{"tenantId":"${target.tenantId}","reconciliationRef":"CHG-2201"}]`;
            for (const text of ['not json', '[{"tenantId":"*"},{"tenantId":"*"}]', '{"tenantId":"*"}']) {
              const hold = restoreHoldOf(text);
              const refused = yield* (yield* serve(restored, { restoreHold: hold })).download(documentPath(target));
              expect([refused.status, refused.headers['cache-control']], text).toEqual([503, 'no-store']);
              yield* requestRefresh(restored, target);
              const run = yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)), {
                restoreHold: hold,
              });
              expect(run.outcome, text).toBe('HELD_RESTORE');
            }
            expect(yield* issuedCount(restored, target)).toBe(before);

            // Another Tenant held, or this one lifted with a reference, or every Tenant held but this one lifted.
            for (const text of [holdText(other), reconciled, `[{"tenantId":"*"},${reconciled.slice(1)}`]) {
              const answered = yield* (yield* serve(restored, { restoreHold: restoreHoldOf(text) })).download(
                documentPath(target),
              );
              expect(answered.status, text).toBe(200);
            }
            // An entry without a reference is a hold, with or without the other Tenants' entries.
            const ownHeld = restoreHoldOf(
              `[{"tenantId":"${target.tenantId}"},{"tenantId":"${other}","reconciliationRef":"CHG-2201"}]`,
            );
            expect(
              (yield* (yield* serve(restored, { restoreHold: ownHeld })).download(documentPath(target))).status,
            ).toBe(503);
            const run = yield* workerRun(restored, target, buildersOver(restored, ownerInputs(facts)), {
              restoreHold: restoreHoldOf(reconciled),
            });
            expect(run.outcome).not.toBe('HELD_RESTORE');
          }),
        ),
      { timeout: 180_000 },
    );

    suite.effect(
      'an attempt that was started before the hold and finishes during it issues nothing',
      () =>
        Effect.scoped(
          Effect.gen(function* oldAttemptFinishes() {
            const { target, world } = yield* issuedFeed();
            const { download } = yield* serve(world);
            const pointer = () => pointerOf(world, target);
            const published = yield* pointer();
            yield* setExclusion(world, target, blue, true);
            yield* requestRefresh(world, target);
            const hold = switchableRestoreHold();
            const old = yield* heldBuild(world, target, buildersOver(world, ownerInputs(facts)), {
              restoreHold: hold.layer,
            });
            // The restore starts while the build is running; the build finishes afterwards.
            const before = yield* issuedCount(world, target);
            hold.hold();
            expect((yield* old.release).outcome).toBe('HELD_RESTORE');
            expect(yield* issuedCount(world, target)).toBe(before);
            expect(yield* pointer()).toBe(published);

            // Lifted: the attempt the hold stopped is a worker that is gone, so its lease lapses, and the build of the
            // same request runs again and issues the exclusion.
            hold.lift();
            yield* world.admin.unsafe(
              `UPDATE "channel_publication".generation_attempt SET lease_expires_at = now() - interval '1 second'
                WHERE target_id = $1 AND state = 'RUNNING'`,
              [target.targetId],
            );
            yield* requestRefresh(world, target);
            const run = yield* workerRun(world, target, buildersOver(world, ownerInputs(facts)), {
              restoreHold: hold.layer,
            });
            expect(run.outcome).toBe('ISSUED');
            expect((yield* download(documentPath(target))).text).not.toContain('blue-offer');
          }),
        ),
      { timeout: 180_000 },
    );

    suite.effect(
      'a backup older than a revocation of an owner answers nothing while held and rebuilds from the owners after the lift',
      () =>
        Effect.scoped(
          Effect.gen(function* olderThanRevocation() {
            const { target, world } = yield* issuedFeed();
            const sitemap = yield* createSitemap(world, {
              application: yield* newApplication,
              host: 'obchod.cz',
              tenantId: yield* uuid,
            });
            const home = page(homepage, '/');
            const removed = page(product(1), '/p/removed');
            expect((yield* refresh(world, sitemap, siteOf([home, removed]))).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const [partName = ''] = partNamesOf((yield* download(documentPath(sitemap))).text);
            const restore = yield* backupOf(world);
            // After the backup the owners withdraw one offer and one page, and both outputs are published without them.
            const revoked = { offers: [named('red-offer', red)] };
            expect((yield* refresh(world, target, revoked)).outcome).toBe('ISSUED');
            expect((yield* refresh(world, sitemap, siteOf([home]))).outcome).toBe('ISSUED');

            const restored = yield* restore;
            // The operator has nothing of Publication to apply again: the owners' facts are not in this database.
            const hold = restoreHoldOf(holdText(target.tenantId, sitemap.tenantId));
            const held = yield* serve(restored, { restoreHold: hold });
            for (const path of [documentPath(target), documentPath(sitemap), partPath(sitemap, partName)]) {
              const refused = yield* held.download(path);
              expect([refused.status, refused.headers['cache-control']]).toEqual([503, 'no-store']);
            }

            // The operator asks each target for a refresh, and it is built from what the owners say now, once the hold is lifted.
            const open = yield* serve(restored);
            for (const [rebuilt, stated] of [
              [target, revoked],
              [sitemap, siteOf([home])],
            ] as const) {
              yield* requestRefresh(restored, rebuilt);
              const builders = buildersOver(restored, ownerInputs(stated));
              expect((yield* workerRun(restored, rebuilt, builders, { restoreHold: hold })).outcome).toBe(
                'HELD_RESTORE',
              );
              expect((yield* workerRun(restored, rebuilt, builders)).outcome).toBe('ISSUED');
            }
            const feed = yield* open.download(documentPath(target));
            expect(feed.status).toBe(200);
            expect(feed.text).toContain('red-offer');
            expect(feed.text).not.toContain('blue-offer');
            const [rebuiltPart = ''] = partNamesOf((yield* open.download(documentPath(sitemap))).text);
            const part = yield* open.download(partPath(sitemap, rebuiltPart));
            expect(part.status).toBe(200);
            expect(part.text).not.toContain('/p/removed');
          }),
        ),
      { timeout: 180_000 },
    );

    suite.effect(
      'a build and a withdrawal request of an earlier activation finish without changing the new one',
      () =>
        Effect.scoped(
          Effect.gen(function* lateWork() {
            const { target, world } = yield* issuedFeed();
            const { activationEpoch: oldEpoch } = yield* stateOf(world, target);
            const late = yield* heldRun(world, target, {
              offers: [offer(red, { description: { brandName: 'Acme', name: 'stale-offer' } })],
            });
            expect((yield* deactivate(world, target)).outcome).toBe('WITHDRAWN');
            yield* activate(world, target);
            expect((yield* refresh(world, target, facts)).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const current = yield* download(documentPath(target));

            expect((yield* late.release).outcome).not.toBe('ISSUED');
            const repeated = yield* deactivate(world, target, oldEpoch);
            expect(repeated).toMatchObject({ outcome: 'NOT_WITHDRAWN', reason: 'STALE_EPOCH' });
            const after = yield* download(documentPath(target));
            expect(after.status).toBe(200);
            expect(after.bytes).toEqual(current.bytes);
            expect(after.headers['etag']).toBe(current.headers['etag']);
          }),
        ),
      { timeout: 90_000 },
    );
  },
);
