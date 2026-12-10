import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Config, Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it, rs } from 'effect-rstest';

import { cuttableRelay } from '../support/cuttable-relay.fixture.ts';
import type { ContentResponse } from '../support/production-http.fixture.ts';

/*
 * A real outage of PostgreSQL and of SpiceDB behind the module's production HTTP assembly while it is running: the
 * assembly reaches both through relays that are then cut. It is not a composed run, and no consumer behind the Shell
 * gateway is involved.
 *
 * Core reads where its database is when it is first imported, so nothing that imports Core is imported here before the
 * environment names the relays.
 */

const TITLE = 'Vybraná stránka';
const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

/** Reroutes PostgreSQL and SpiceDB of this process through relays, for the lifetime of the scope. */
const relayedEnvironment = Effect.gen(function* relayedEnvironment() {
  const rerouted = yield* Config.schema(Schema.URLFromString, 'DATABASE_URL');
  const [host = '', port = ''] = (yield* Config.String('SPICEDB_ENDPOINT')).split(':');
  const database = yield* cuttableRelay(Number(rerouted.port));
  const spiceDb = yield* cuttableRelay(Number(port));
  rerouted.port = String(database.port);
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      rs.stubEnv('DATABASE_URL', rerouted.href);
      rs.stubEnv('SPICEDB_ENDPOINT', `${host}:${spiceDb.port}`);
    }),
    () => Effect.sync(() => rs.unstubAllEnvs()),
  );
  return { database, spiceDb };
});

/** Everything an answer says but the moment it was observed. */
const said = ({ status, text }: ContentResponse) => `${status} ${text.replace(/"observedAt":"[^"]*",?/u, '')}`;

const asked = (useKey: string) => ({ context: {}, language: 'cs', use: { useKey } });

describe('the published reads while a dependency is down', () => {
  it.live(
    '1449-S11/1450-S11/1460-S10 report a cut PostgreSQL or SpiceDB as retryably unavailable, never as an empty selection',
    () =>
      Effect.gen(function* outage() {
        const { database, spiceDb } = yield* relayedEnvironment;
        const [{ makeContentApiRuntime }, { publishedTenant }, { referenceConsumer }] = yield* Effect.promise(
          async () =>
            await Promise.all([
              import('../../api/index.ts'),
              import('../support/published.fixture.ts'),
              import('../support/reference-consumer.ts'),
            ] as const),
        );
        const content = yield* publishedTenant(makeContentApiRuntime);
        const { askChanges, askPublished, askSet, editor, publishedVariant, select, storefront } = content;
        // The relays are up again before anything the test mounted is closed.
        yield* Effect.addFinalizer(() => Effect.andThen(database.restore, spiceDb.restore));
        const page = yield* publishedVariant('PAGE', {
          blocks: [{ blockId: 'p', spans: [{ text: TITLE, type: 'text' }], type: 'paragraph' }],
          title: TITLE,
        });
        yield* select(page);
        /** A use with a text, a use with none, the set and the change feed. */
        const everyRead = (principal: typeof storefront) =>
          Effect.all(
            [
              askPublished(asked('about-us'), principal),
              askPublished(asked('nothing-chosen'), principal),
              askSet({ context: {} }, principal),
              askChanges({ after: 0, context: {} }, principal),
            ],
            { concurrency: 1 },
          );
        const expectUnavailable = (responses: readonly ContentResponse[]) => {
          for (const { body, status, text } of responses) {
            expect(status, text).toBe(503);
            expect(body).toMatchObject({ retryable: true });
            expect(text).not.toContain('NO_SELECTION');
            expect(text).not.toContain(TITLE);
          }
        };

        const storefrontBefore = yield* everyRead(storefront);
        const staffBefore = yield* everyRead(editor);
        const outcomes = [...storefrontBefore, ...staffBefore].map(({ status }) => status);
        expect(new Set(outcomes)).toEqual(new Set([200]));
        // While Content can answer, the use nobody chose a text for is the one reported absence.
        expect(storefrontBefore[0]?.text).toContain(TITLE);
        expect(storefrontBefore[1]?.body).toMatchObject({ outcome: 'NO_SELECTION' });
        expect(database.relayed()).toBeGreaterThan(0);
        expect(spiceDb.relayed()).toBeGreaterThan(0);

        const consumer = referenceConsumer(content);
        yield* consumer.bootstrap();
        const stored = consumer.save();

        yield* database.cut;
        expectUnavailable(yield* everyRead(storefront));
        expectUnavailable(yield* everyRead(editor));
        // A consumer restarted now keeps what it stored, serves none of it and claims no complete set.
        const restarted = referenceConsumer(content, stored);
        yield* restarted.sync();
        expect(yield* restarted.bootstrap()).toEqual({ proved: false });
        expect(restarted.held()).toEqual(['about-us||cs']);
        expect(restarted.served('about-us')).toBeUndefined();
        expect(restarted.complete()).toBe(false);
        yield* database.restore;
        yield* restarted.sync();
        expect(restarted.served('about-us')?.title).toBe(TITLE);
        expect((yield* everyRead(storefront)).map(said)).toEqual(storefrontBefore.map(said));

        yield* spiceDb.cut;
        expectUnavailable(yield* everyRead(editor));
        // The storefront client is admitted by its Core workload binding, so this outage changes none of its answers.
        expect((yield* everyRead(storefront)).map(said)).toEqual(storefrontBefore.map(said));
      }).pipe(Effect.scoped, Effect.provide(services)),
    180_000,
  );
});
