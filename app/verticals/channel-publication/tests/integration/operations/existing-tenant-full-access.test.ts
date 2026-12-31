import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import {
  followReleaseFullAccess,
  releaseActorId,
} from '../../../../../packages/core-runtime/src/install/release-full-access.ts';
import { seedTargets, storedState } from '../../support/operator-targets.fixture.ts';
import {
  REFUSED,
  askedBy,
  endTenantAssignment,
  existingTenants,
  fullAccessOf,
  itemsOf,
  listed,
  updateInterval,
  revisionsOf,
  scopeOf,
} from '../../support/existing-tenant.spec.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * #2388: the unchanged full-access template of a Tenant that existed before D27, through the mounted routes of one D27
 * Read and one D27 change. ADR-0030: it follows an approved release through Core's release step alone, with no
 * adoption. A Role a person changed takes the other way, in `existing-tenant-adoption.test.ts`.
 */

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

// The published composition and the gateway assertion are read against the real clock.
it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })(
  'a tenant that existed before D27 (#1746, #2388)',
  (suite) => {
    suite.effect(
      'gains D27 in its unchanged full-access Role through the release step alone, for its Current holders only',
      () =>
        Effect.scoped(
          Effect.gen(function* unchangedTemplateFollows() {
            const { core, mounted, other, publish, tenant } = yield* existingTenants();
            const scope = yield* scopeOf(tenant.owner);
            const { feed } = yield* seedTargets(mounted, tenant.owner);
            const seeded = yield* storedState(mounted, tenant.tenantId);
            const first = { expectedScheduleVersion: 1, intervalSeconds: 3600, targetId: feed };
            expect(seeded.map(({ interval_seconds }) => interval_seconds)).not.toContain(first.intervalSeconds);
            const before = yield* fullAccessOf(core, scope);
            yield* endTenantAssignment(core, scope, tenant.former, before);
            const bootstrapped = {
              author: tenant.owner.principalId,
              catalog: before.revision.catalogSnapshotId,
              provenance: 'template',
              revision: 1,
              template_key: 'full_access',
            };
            expect(yield* revisionsOf(mounted, before)).toEqual([bootstrapped]);
            for (const caller of [tenant.owner, tenant.colleague, tenant.former]) {
              expect(yield* askedBy(mounted, caller, first)).toMatchObject(REFUSED);
            }

            // The publication alone grants nothing, not even to the template that will follow it.
            const published = yield* publish;
            expect(published).not.toBe(before.revision.catalogSnapshotId);
            expect(yield* askedBy(mounted, tenant.owner, first)).toMatchObject(REFUSED);
            expect(yield* storedState(mounted, tenant.tenantId)).toEqual(seeded);

            const follow = (tenantId: string) =>
              followReleaseFullAccess(published, [tenantId]).pipe(Effect.provide(core));
            expect((yield* follow(tenant.tenantId)).report).toEqual([
              { followed: 1, retired: 0, tenantId: tenant.tenantId },
            ]);
            // One successor by the release actor, still the template and pinned to the published release.
            const followed = {
              ...bootstrapped,
              author: releaseActorId(tenant.tenantId),
              catalog: published,
              revision: 2,
            };
            const history = [bootstrapped, followed];
            expect(yield* revisionsOf(mounted, before)).toEqual(history);

            // A retry can repair a missed projection. Exercise both operations before it.
            const ownerUpdate = yield* updateInterval(mounted, tenant.owner, first, seeded);
            const { change, decisions, list } = yield* itemsOf(core, scope);
            expect(decisions).toEqual([]);
            expect([change.automaticRoleIds, list.automaticRoleIds]).toEqual([[before.role.id], [before.role.id]]);

            expect((yield* follow(tenant.tenantId)).report).toEqual([
              { followed: 0, retired: 0, tenantId: tenant.tenantId },
            ]);
            expect(yield* revisionsOf(mounted, before)).toEqual(history);
            expect(yield* mounted.read(tenant.owner, 'list-targets', {})).toMatchObject(listed(feed));
            expect(yield* storedState(mounted, tenant.tenantId)).toEqual(ownerUpdate.stored);

            const second = {
              expectedScheduleVersion: ownerUpdate.scheduleVersion,
              intervalSeconds: 7200,
              targetId: feed,
            };
            const colleagueUpdate = yield* updateInterval(mounted, tenant.colleague, second, ownerUpdate.stored);
            const next = { ...first, expectedScheduleVersion: colleagueUpdate.scheduleVersion };
            yield* endTenantAssignment(core, scope, tenant.colleague, before);
            for (const caller of [tenant.colleague, tenant.former]) {
              expect(yield* askedBy(mounted, caller, next)).toMatchObject(REFUSED);
            }
            const inCompany = { ...tenant.colleague, legalEntityId: tenant.bootstrap.tenant.legalEntity.legalEntityId };
            expect(yield* askedBy(mounted, inCompany, next)).toMatchObject(REFUSED);
            expect(yield* mounted.read(tenant.owner, 'list-targets', {})).toMatchObject(listed(feed));

            // Another Tenant follows on its own, and its full access reaches nothing of this one.
            expect(yield* askedBy(mounted, other.owner, next)).toMatchObject(REFUSED);
            expect((yield* follow(other.tenantId)).report).toEqual([
              { followed: 1, retired: 0, tenantId: other.tenantId },
            ]);
            const foreign = yield* askedBy(mounted, other.owner, next);
            expect([foreign.list.status, foreign.list.body]).toEqual([200, { items: [] }]);
            expect(foreign.change.status).toBe(404);
            expect(yield* storedState(mounted, tenant.tenantId)).toEqual(colleagueUpdate.stored);
          }),
        ),
      { timeout: 180_000 },
    );
  },
);
