import { createActionCollector } from '@app/core-runtime/testing/actions';
import { Layer, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ItemExplanationResponseContract,
  StatusSummaryResponseContract,
} from '../../../shared/diagnostic-contracts.ts';
import { deactivateFeedAction } from '../../../src/actions/deactivate-feed.action.ts';
import { ActivationEpochSchema, PublicationTargetIdSchema } from '../../../src/domain/identifiers.ts';
import { ItemIdentitySchema } from '../../../src/domain/items.ts';
import { targetDiagnosticsService } from '../../../src/services/target-diagnostics.service.ts';
import {
  acceptanceServices,
  act,
  activeFeed,
  documentPath,
  makeAcceptanceWorld,
  newApplication,
  OPERATOR,
  refresh,
  serve,
  sha256Of,
} from '../../support/acceptance-world.fixture.ts';
import { offer, selectionOf, uuid as selectionId } from '../../support/feed-world.fixture.ts';
import { scopeFor } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

/*
 * Acceptance of #1742 "Historical bytes no longer retained" for the D27 layer: a revision whose file was served and then
 * withdrawn is inspected through the protected Reads. D27 keeps a reference of each owner statement and a digest of each
 * file, never the statement or an archive of the file, so the owner evidence itself is not available to these Reads.
 * Real PostgreSQL, worker and socket; test owners and the test-owned serving boundary, so it is no integrated PASS.
 */

const selection = selectionOf({ variantId: selectionId(11) });
const NAME = 'Cervena zidle';
const PRICE = '120.00';
const ADDRESS = 'https://obchod.cz/p/cervena-zidle';

const facts = {
  offers: [
    offer(selection, {
      address: ADDRESS,
      description: { brandName: 'Acme', description: `Popis: ${NAME}.`, name: NAME },
      price: PRICE,
    }),
  ],
};

const summaryOf = (world: LifecycleWorld, target: SeededTarget) =>
  world.inTenant(target.tenantId, (transaction) =>
    Effect.gen(function* inspect() {
      const scope = yield* scopeFor(target.tenantId);
      const reads = yield* targetDiagnosticsService(transaction, scope, undefined, { groups: [] });
      const targetId = PublicationTargetIdSchema.make(target.targetId);
      const status = yield* reads.statusSummary(targetId);
      const explained = yield* reads.itemExplanation({
        item: ItemIdentitySchema.make({ _tag: 'OfferItem', selection }),
        targetId,
      });
      return {
        explained: yield* Schema.encodeEffect(Schema.fromJsonString(ItemExplanationResponseContract))(explained),
        explanation: explained,
        history: status,
        reported: yield* Schema.encodeEffect(Schema.fromJsonString(StatusSummaryResponseContract))(status),
      };
    }),
  );

const Count = Schema.Struct({ n: Schema.Int });

it.layer(Layer.merge(acceptanceServices, standInDatabaseClock), { excludeTestServices: true })(
  'acceptance #1742: history without bytes',
  (suite) => {
    suite.effect('reports the references and digests of a withdrawn revision and no file or value of it', () =>
      Effect.scoped(
        Effect.gen(function* withoutBytes() {
          const world = yield* makeAcceptanceWorld;
          const tenantId = yield* uuid;
          const target = yield* activeFeed(world, {
            account: yield* uuid,
            application: yield* newApplication,
            output: 'HEUREKA',
            sellingLegalEntityId: yield* uuid,
            tenantId,
          });
          yield* refresh(world, target, facts);
          const { download } = yield* serve(world);
          const served = yield* download(documentPath(target));
          expect(served.text).toContain(PRICE);
          const before = yield* summaryOf(world, target);

          yield* act(world, tenantId, (operations) =>
            operations.deactivateFeed(
              createActionCollector(
                deactivateFeedAction.descriptor.domainEvents,
                'commerce.channel-publication',
                deactivateFeedAction.descriptor.accessEvidencePolicy,
              ),
              {
                expectedActivationEpoch: ActivationEpochSchema.make(1),
                output: 'HEUREKA',
                targetId: PublicationTargetIdSchema.make(target.targetId),
              },
              OPERATOR,
            ),
          );
          const chunks = yield* world.select(
            Count,
            `SELECT count(*)::int AS n FROM "channel_publication".artifact_chunk WHERE target_id = $1`,
            [target.targetId],
          );
          expect(chunks[0]?.n).toBe(0);
          const gone = yield* download(documentPath(target));
          expect(gone.status).toBe(404);
          expect(gone.text).not.toContain(PRICE);

          const after = yield* summaryOf(world, target);
          // The established evidence: the same references and the digest of exactly the bytes that were served.
          expect(after.history.latestRevision).toEqual(before.history.latestRevision);
          expect(after.history.latestRevision?.evidence.length).toBeGreaterThan(0);
          expect(after.history.latestRevision?.artifacts).toEqual([
            expect.objectContaining({ byteLength: served.bytes.byteLength, sha256: yield* sha256Of(served.bytes) }),
          ]);
          expect(after.history.lastIssuance).toEqual(before.history.lastIssuance);
          // The limits: withdrawn, refused and not published.
          expect(after.history.withdrawal).toMatchObject({ epoch: 1, state: 'ACCEPTED' });
          expect(after.history.serving).toEqual({ reason: 'WITHDRAWN', state: 'REFUSED' });
          expect(after.history.published).toBeUndefined();
          expect(before.explanation).toHaveProperty('publishedRevision');
          expect(after.explanation).not.toHaveProperty('publishedRevision');
          expect(after.explanation).not.toHaveProperty('inPublishedRevision');
          // Nothing of the file or of an owner's value is given back.
          for (const answered of [after.reported, after.explained]) {
            for (const value of [PRICE, NAME, ADDRESS, 'SHOPITEM']) {
              expect(answered).not.toContain(value);
            }
          }
        }),
      ),
    );
  },
);
