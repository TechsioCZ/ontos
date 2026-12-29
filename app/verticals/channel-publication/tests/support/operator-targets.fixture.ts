import { createActionCollector } from '@app/core-runtime/testing/actions';
import { Layer, Effect, Schema } from 'effect';

import { CreateTargetPayloadSchema } from '../../shared/operator-contracts.ts';
import { activateFeedAction } from '../../src/actions/activate-feed.action.ts';
import { ActivationEpochSchema } from '../../src/domain/identifiers.ts';
import { targetOperationsService } from '../../src/services/target-operations.service.ts';
import type { Caller, mountChannelPublication } from './operator-http.fixture.ts';
import { feedContextPayload, operatorOwners, sitemapContextPayload } from './operator-owners.fixture.ts';

/*
 * LABELLED TEST SETUP: the publication targets an operator suite changes over the mounted routes, created through the
 * operator operations with test owners, and what the database stores of them.
 */

export type Mounted = Effect.Success<ReturnType<typeof mountChannelPublication>>;

/** A sitemap and an activated feed of one Tenant, created by the given Principal through the operator operations. */
export const seedTargets = Effect.fnUntraced(function* seedTargets(mounted: Mounted, operator: Caller) {
  const { principalId, tenantId } = operator;
  const decode = Schema.decodeUnknownEffect(CreateTargetPayloadSchema);
  const sitemap = yield* sitemapContextPayload.pipe(Effect.flatMap(decode));
  const feed = yield* feedContextPayload.pipe(
    Effect.flatMap((payload) =>
      decode({
        ...payload,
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
      const createdSitemap = yield* operations.createTarget({ collector, payload: sitemap, principalId });
      const createdFeed = yield* operations.createTarget({ collector, payload: feed, principalId });
      yield* operations.activateFeed(
        collector,
        {
          expectedActivationEpoch: ActivationEpochSchema.make(0),
          output: 'HEUREKA',
          targetId: createdFeed.targetId,
        },
        principalId,
      );
      return { feed: createdFeed.targetId, sitemap: createdSitemap.targetId };
    }).pipe(Effect.provideContext(owners)),
  );
});

const StoredState = Schema.Array(
  Schema.Struct({
    activation_epoch: Schema.Number,
    configuration_version: Schema.Number,
    intent_state: Schema.String,
    interval_seconds: Schema.Number,
    refresh_requests: Schema.Number,
    schedule_version: Schema.Number,
    target_id: Schema.String,
  }),
);

/** What the seeded targets of one Tenant store, the feed before the sitemap. */
export const storedState = (mounted: Mounted, tenantId: string) =>
  mounted.administrator`
    SELECT target.id::text AS target_id,
           target.activation_epoch::int,
           target.current_configuration_version::int AS configuration_version,
           target.intent_state,
           schedule.interval_seconds::int,
           schedule.version::int AS schedule_version,
           (SELECT count(*) FROM channel_publication.refresh_intent AS request
             WHERE request.tenant_id = target.tenant_id AND request.target_id = target.id)::int AS refresh_requests
      FROM channel_publication.publication_target AS target
      JOIN channel_publication.refresh_schedule AS schedule
        ON schedule.tenant_id = target.tenant_id AND schedule.target_id = target.id
     WHERE target.tenant_id = ${tenantId}
     ORDER BY target.output
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(StoredState)), Effect.orDie);
