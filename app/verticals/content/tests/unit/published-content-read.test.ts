import { PublishedContentRequestSchema } from '@app/content-contracts/published-content';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { DateTime, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { paragraph, words } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { answeredInContext } from '../../src/api/public-read.ts';
import { answerPublishedContent, publishedContentCalls } from '../../src/api/published-content.read.ts';
import type { PublishedTextQueries } from '../../src/api/published-content.read.ts';
import { storedDocument } from '../../src/domain/stored-document.ts';
import { StorefrontContextVerifierLive } from '../../src/integrations/storefront-context-verifier.ts';

/*
 * Which statements a published answer takes, and in how many transactions. Their SQL is proved on native PostgreSQL by
 * `published-queries.test.ts`.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const contentId = '22222222-2222-4222-8222-222222222222';
const variantId = '33333333-3333-4333-8333-333333333333';
const revisionId = '44444444-4444-4444-8444-444444444444';
const blockVariantId = '55555555-5555-4555-8555-555555555555';

const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '99999999-9999-4999-8999-999999999999',
    authContextRef: 'session:published-content',
    authMethod: 'session',
    principalId: '88888888-8888-4888-8888-888888888888',
    tenantId,
  }),
  correlationId: 'published-content',
};
const tenant = { kind: 'TENANT' } as const;

const asStored = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const plain = asStored({ blocks: [paragraph('text', words('Text'))], title: 'Page' });
const placing = asStored({
  blocks: [
    {
      blockId: 'slot',
      blockVariantRef: {
        moduleId: 'commerce.content',
        resourceId: blockVariantId,
        resourceType: 'commerce.content.content-variant',
        tenantId,
      },
      type: 'blockReference',
    },
  ],
  title: 'Page',
});

/** The statements over one published page, with the change positions seen one look after another. */
const statementsOver = (document: typeof plain, ...positions: readonly number[]) => {
  const taken: string[] = [];
  const pending = [...positions];
  const look = () => pending.shift() ?? 0;
  const take = <Value>(name: string, value: () => Value) =>
    Effect.sync(() => {
      taken.push(name);
      return value();
    });
  const services: PublishedTextQueries = {
    // Core Media reads nothing for a text without images.
    articleDimensions: (_variantId, ids) =>
      ids.length === 0 ? Effect.succeed([]) : take('articleDimensions', () => []),
    blockVariants: () =>
      take('blockVariants', () => [
        { bytes: 0, contentId, publication: { state: 'WITHDRAWN' as const }, variantId: blockVariantId },
      ]),
    determinations: () => take('determinations', () => []),
    documents: () => take('documents', () => []),
    languages: () => take('languages', () => []),
    position: () => take('position', look),
    publishedUse: () =>
      take('publishedUse', () => ({
        position: look(),
        uses: [
          {
            determination: {
              choice: 'VARIANT' as const,
              target: tenant,
              variant: { contentId, publication: { revisionId, state: 'PUBLISHED' as const }, variantId },
            },
            page: Option.some({
              bytes: 1,
              document: storedDocument(1, document),
              kind: 'PAGE',
              scope: tenant,
              subjectKey: '',
            }),
          },
        ],
      })),
  };
  return { services, taken };
};

const input = Schema.decodeUnknownSync(PublishedContentRequestSchema)({
  context: {},
  language: 'cs',
  use: { useKey: 'about-us' },
});
const asked = { input, target: tenant, tenantId };

it.effect('answers a text that needs no other published fact from one statement', () =>
  Effect.gen(function* alone() {
    const { services, taken } = statementsOver(plain, 7);
    expect(yield* answerPublishedContent(asked, services)).toMatchObject({
      changePosition: 7,
      outcome: 'PUBLISHED',
      title: 'Page',
    });
    expect(taken).toEqual(['publishedUse']);
  }),
);

it.effect('looks at the position again after a placed block, and reads both again when it moved', () =>
  Effect.gen(function* placed() {
    const still = statementsOver(placing, 7, 7);
    expect(yield* answerPublishedContent(asked, still.services)).toMatchObject({ changePosition: 7 });
    expect(still.taken).toEqual(['publishedUse', 'blockVariants', 'position']);

    const moved = statementsOver(placing, 7, 8, 8, 8);
    expect(yield* answerPublishedContent(asked, moved.services)).toMatchObject({ changePosition: 8 });
    const restless = yield* Effect.flip(answerPublishedContent(asked, statementsOver(placing, 1, 2, 3, 4).services));
    expect(Predicate.isTagged(restless, 'ReadHandlerUnavailable')).toBe(true);
  }),
);

const reading = (context: typeof input.context, publicationWorkload = false) => {
  const answered: string[] = [];
  const standIn = makeExecutionStandIn(publishedContentCalls, {
    answers: {},
    operationAt: DateTime.makeUnsafe('2026-12-01T10:00:00.000Z'),
    services: () => ({ admittedMachines: Effect.succeed({ publicationWorkload, storefrontClient: true }) }),
  });
  const run = answeredInContext(
    { context },
    { scope, transaction: standIn.transaction },
    (request) => standIn.call('storefrontCurrent', request),
    ({ target }) =>
      Effect.sync(() => {
        answered.push(target.kind);
        return target.kind;
      }),
  );
  return { answered, run, steps: () => standIn.steps.map(({ kind }) => kind) };
};

it.layer(StorefrontContextVerifierLive.pipe(Layer.provide(nodeCryptoLayer)))('published read context', (suite) => {
  suite.effect('admits and answers the Tenant context in one transaction', () =>
    Effect.gen(function* oneTransaction() {
      const read = reading({});
      expect(yield* read.run).toBe('TENANT');
      expect(read.steps()).toEqual(['begin', 'end']);
    }),
  );

  suite.effect('answers nothing to a publication build that names no publication, or a client out of its context', () =>
    Effect.gen(function* refused() {
      for (const read of [reading({}, true), reading({ channel: 'B2C' })]) {
        expect(Predicate.isTagged(yield* Effect.flip(read.run), 'ReadPermissionDenied')).toBe(true);
        expect(read.answered).toEqual([]);
        expect(read.steps()).toEqual(['begin', 'end']);
      }
    }),
  );
});
