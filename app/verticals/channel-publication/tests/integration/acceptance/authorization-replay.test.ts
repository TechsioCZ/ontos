import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { createActionCollector } from '@app/core-runtime/testing/actions';
import { environmentTestAccessTarget } from '@app/core-runtime/testing/tenant-access';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { makeTestTenantRoleAccess } from '../../../../../packages/core-runtime/src/testing/tenant-access-roles.ts';
import { makeChannelPublicationApiRuntime } from '../../../api/index.ts';
import { CreateTargetPayloadSchema } from '../../../shared/operator-contracts.ts';
import { activateFeedAction } from '../../../src/actions/activate-feed.action.ts';
import { ActivationEpochSchema } from '../../../src/domain/identifiers.ts';
import { targetOperationsService } from '../../../src/services/target-operations.service.ts';
import { mountChannelPublication } from '../../support/operator-http.fixture.ts';
import type { Caller } from '../../support/operator-http.fixture.ts';
import { feedContextPayload, operatorOwners } from '../../support/operator-owners.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * Acceptance of #1746: a withdrawal whose answer was lost, the permission then removed and the original request sent
 * again, over the mounted HTTP routes of the production assembly with real SpiceDB, PostgreSQL and Core's own idempotency
 * and Current access. Owners stay unbound behind the routes; the feed is set up through the operator operations with test
 * owners, which only stands in for what an owner would have confirmed.
 */

type Mounted = Effect.Success<ReturnType<typeof mountChannelPublication>>;

/** An activated feed of the Tenant, created by the given Principal through the operator operations. */
const activatedFeed = Effect.fnUntraced(function* activatedFeed(mounted: Mounted, operator: Caller) {
  const { principalId, tenantId } = operator;
  const payload = yield* feedContextPayload.pipe(
    Effect.flatMap((feed) =>
      Schema.decodeUnknownEffect(CreateTargetPayloadSchema)({
        ...feed,
        registration: { accountKey: tenantId, sourceKey: 'eshop-feed', targetCountry: 'CZ' },
      }),
    ),
  );
  const owners = yield* Layer.build(operatorOwners);
  return yield* mounted.inTenant(tenantId, (transaction) =>
    Effect.gen(function* seed() {
      const operations = yield* targetOperationsService(transaction);
      const collector = createActionCollector(
        activateFeedAction.descriptor.domainEvents,
        'commerce.channel-publication',
        activateFeedAction.descriptor.accessEvidencePolicy,
      );
      const { targetId } = yield* operations.createTarget({ collector, payload, principalId });
      yield* operations.activateFeed(
        collector,
        { expectedActivationEpoch: ActivationEpochSchema.make(0), output: 'HEUREKA', targetId },
        principalId,
      );
      return targetId;
    }).pipe(Effect.provideContext(owners)),
  );
});

const Stored = Schema.Array(
  Schema.Struct({ activation_epoch: Schema.Number, intent_state: Schema.String, withdrawals: Schema.Number }),
);

const storedState = (mounted: Mounted, targetId: string) =>
  mounted.administrator`
    SELECT target.activation_epoch::int, target.intent_state,
           (SELECT count(*) FROM channel_publication.withdrawal AS ended
             WHERE ended.tenant_id = target.tenant_id AND ended.target_id = target.id)::int AS withdrawals
      FROM channel_publication.publication_target AS target
     WHERE target.id = ${targetId}
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Stored)), Effect.orDie);

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })(
  'acceptance #1746: permission removal and replay of a lost response',
  (suite) => {
    suite.effect(
      'a replay after the permission is removed changes nothing, shows nothing and does not deny what happened',
      () =>
        Effect.gen(function* replayAfterRemoval() {
          const mounted = yield* mountChannelPublication(makeChannelPublicationApiRuntime);
          const tenant = yield* mounted.newTenant;
          const other = yield* mounted.newTenant;
          const targetId = yield* activatedFeed(mounted, tenant.manager);
          const key = yield* uuid;
          const body = { expectedActivationEpoch: 1, output: 'HEUREKA', targetId };
          const withdraw = () => mounted.post(tenant.manager, 'deactivate-feed', body, key);

          // Another Tenant's operator cannot reach the target and is told nothing about it.
          const foreign = yield* mounted.post(other.manager, 'deactivate-feed', body);
          expect(foreign.status).not.toBe(200);
          expect(foreign.text).not.toContain(targetId);
          expect(yield* storedState(mounted, targetId)).toEqual([
            { activation_epoch: 1, intent_state: 'ACTIVE', withdrawals: 0 },
          ]);

          const original = yield* withdraw();
          expect(original.status, original.text).toBe(200);
          const after = yield* storedState(mounted, targetId);
          expect(after[0]?.withdrawals).toBe(1);
          // The answer is lost: while the permission holds, the replay gives the same answer and no second effect.
          const replayed = yield* withdraw();
          expect([replayed.status, replayed.body]).toEqual([original.status, original.body]);
          expect(yield* storedState(mounted, targetId)).toEqual(after);

          const access = yield* environmentTestAccessTarget;
          const roles = yield* makeTestTenantRoleAccess({
            ...access,
            legalEntityIds: [tenant.legalEntityId],
            principalId: tenant.manager.principalId,
            tenantId: tenant.tenantId,
          });
          yield* roles.endHeldRoles();

          // Core answers that the request is committed and no more: no result, no target, and never that nothing
          // happened. A new request of the same person is refused.
          const again = yield* withdraw();
          expect(again.status, again.text).toBe(409);
          expect(again.text).toContain('action_already_committed');
          expect(again.text).not.toContain(targetId);
          expect(again.text).not.toMatch(/WITHDRAWN|withdrawalId/u);
          const anew = yield* mounted.post(tenant.manager, 'deactivate-feed', body);
          expect(anew.status, anew.text).toBe(403);
          expect(anew.text).not.toContain(targetId);
          const outcome = yield* mounted.read(tenant.manager, 'status-summary', { targetId });
          expect(outcome.status).toBe(403);
          expect(outcome.text).not.toContain(targetId);
          expect(yield* storedState(mounted, targetId)).toEqual(after);
          // Who may still read sees that it happened.
          const seen = yield* mounted.read(tenant.reader, 'status-summary', { targetId });
          expect(seen.status, seen.text).toBe(200);
          expect(seen.text).toContain('WITHDRAWN');
        }),
      { timeout: 180_000 },
    );
  },
);
