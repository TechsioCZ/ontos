import { ContentMediaCurrentRequestSchema } from '@app/content-contracts/content-media-current';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  CallForbiddenSchema,
  CallUnavailableSchema,
  RequestExecutionSchema,
  callOkSchema,
} from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { coreOperations } from '@app/core-runtime/sdk/core';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { CurrentStorefrontApplicationRequest } from '@app/storefront-registry-contracts/current-storefront-application';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { DateTime, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { paragraph, words } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { contentMediaCurrentCalls, runContentMediaCurrent } from '../../src/api/content-media-current.read.ts';
import type { ContentMediaQueries } from '../../src/api/content-media-current.read.ts';
import type { VariantPublication, StorefrontVerification } from '../../src/domain/resolution.ts';
import { StorefrontContextVerifierLive } from '../../src/integrations/storefront-context-verifier.ts';

/*
 * The media read over Core's stand-ins, which die on a call while a transaction is open: what it asks its two owners
 * about, and what it answers when the published revisions are not the ones it asked about. Authorization and storage are proven
 * over the production assembly, and Core's own answers by the composed acceptance.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const contentId = '22222222-2222-4222-8222-222222222222';
const variantId = '33333333-3333-4333-8333-333333333333';
const blockVariantId = '44444444-4444-4444-8444-444444444444';
const firstRevision = '55555555-5555-4555-8555-555555555551';
const secondRevision = '55555555-5555-4555-8555-555555555552';
const blockRevision = '66666666-6666-4666-8666-666666666661';
const laterBlockRevision = '66666666-6666-4666-8666-666666666662';
const assetA = '77777777-7777-4777-8777-77777777777a';
const assetB = '77777777-7777-4777-8777-77777777777b';
const at = '2026-12-01T00:00:00.000Z';

const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '99999999-9999-4999-8999-999999999999',
  authContextRef: 'session:content-media-current',
  authMethod: 'session',
  principalId: '88888888-8888-4888-8888-888888888888',
  tenantId,
});
const scope: OperationalScope = { ...principal, correlationId: 'content-media-current-read' };

const assetRef = (resourceId: string) =>
  ({ moduleId: 'core.media', resourceId, resourceType: 'core.media.asset', tenantId }) as const;
const placement = (blockId: string, resourceId: string) => ({
  alt: 'Schéma',
  assetRef: assetRef(resourceId),
  blockId,
  type: 'mediaPlacement',
});
const slot = {
  blockId: 'slot',
  blockVariantRef: {
    moduleId: 'commerce.content',
    resourceId: blockVariantId,
    resourceType: 'commerce.content.content-variant',
    tenantId,
  },
  type: 'blockReference',
};
/** A document as it is stored: plain JSON. */
const asStored = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const page = asStored({
  blocks: [placement('top', assetA), paragraph('text', words('Text')), slot, placement('bottom', assetA)],
  title: 'Údržba',
});
const textOnly = asStored({ blocks: [], title: 'Jen text' });
const namedBlock = asStored({ blocks: [placement('inner', assetB)], title: 'Blok' });

/** What one transaction sees. */
interface Stored {
  readonly block?: VariantPublication;
  readonly page?: VariantPublication | undefined;
  readonly pageDocument?: typeof page;
  /** The change positions seen one look after another; the last one repeats. */
  readonly positions?: readonly number[];
  readonly scope?: { readonly kind: 'TENANT' } | { readonly channel: 'B2C'; readonly kind: 'CHANNEL' };
}

const published = (revisionId: string): VariantPublication => ({ revisionId, state: 'PUBLISHED' });

const queries = (stored: Stored): ContentMediaQueries => {
  const block = stored.block ?? published(blockRevision);
  const positions = [...(stored.positions ?? [1])];
  return {
    admittedMachines: Effect.succeed({ publicationWorkload: false, storefrontClient: false }),
    blockVariants: () => Effect.succeed([{ bytes: 1, contentId, publication: block, variantId: blockVariantId }]),
    documents: (revisionIds) =>
      Effect.succeed(
        revisionIds.map((revisionId) => ({
          document: namedBlock,
          formatVersion: 1,
          revisionId,
          variantId: blockVariantId,
        })),
      ),
    mediaVariant: (askedContentId, askedVariantId) =>
      Effect.succeed(
        askedContentId === contentId && askedVariantId === variantId && stored.page !== undefined
          ? Option.some({ publication: stored.page, scope: stored.scope ?? { kind: 'TENANT' } })
          : Option.none(),
      ),
    page: () =>
      Effect.succeed({
        bytes: 1,
        channel: null,
        document: stored.pageDocument ?? page,
        formatVersion: 1,
        kind: 'PAGE',
        scope: { kind: 'TENANT' },
        scopeKind: 'TENANT',
        storefrontAppId: null,
        subjectKey: '',
      }),
    position: () => Effect.sync(() => (positions.length > 1 ? (positions.shift() ?? 1) : (positions[0] ?? 1))),
  };
};

type CoreAnswer = typeof coreOperations.assetCurrent.response.Type;
const availableAll = (refs: readonly { readonly resourceId: string }[]): CallOutcome<CoreAnswer> =>
  callOkSchema(coreOperations.assetCurrent.response).make({
    value: {
      entries: refs.map(({ resourceId }) => ({
        current: { resourceRef: assetRef(resourceId), revision: 1 as const },
        kind: 'AVAILABLE' as const,
        resourceRef: assetRef(resourceId),
      })),
    },
  });

/** What Storefront Registry is stated to answer about what was asked. */
const storefrontAnswer = (asked: CurrentStorefrontApplicationRequest, verification: StorefrontVerification) => {
  if (verification === 'OWNER_UNAVAILABLE') {
    return CallUnavailableSchema.make({ reason: 'down', retryable: true });
  }
  const stated =
    verification === 'ELIGIBLE'
      ? {
          allowedChannels: ['B2C'],
          allowedOrigins: [],
          effectiveInterval: { effectiveFrom: '1969-01-01T00:00:00.000Z' },
          lifecycle: 'ACTIVE',
          observedAt: '1969-01-01T00:00:00.000Z',
          outcome: 'CURRENT',
          ownerRevision: 'r1',
          storefrontApplicationId: '55555555-5555-4555-8555-555555555555',
        }
      : { outcome: 'NOT_FOUND', reason: 'none' };
  return callOkSchema(CurrentStorefrontApplicationResponseSchema).make({
    value: Schema.decodeUnknownSync(CurrentStorefrontApplicationResponseSchema)({ ...asked, ...stated }),
  });
};

const harness = (input: {
  readonly core?: (refs: readonly { readonly resourceId: string }[]) => CallOutcome<CoreAnswer>;
  /** What each transaction sees, by its sequence (1, 2, ...); the last one repeats. */
  readonly stored: readonly [Stored, ...Stored[]];
  readonly storefront?: StorefrontVerification;
}) => {
  const core = input.core ?? availableAll;
  const standIn = makeExecutionStandIn(contentMediaCurrentCalls, {
    answers: {
      ownerCurrent: (payload) => Effect.succeed(core(payload.mediaAssetRefs)),
      storefrontCurrent: (asked) => Effect.succeed(storefrontAnswer(asked, input.storefront ?? 'OWNER_UNAVAILABLE')),
    },
    operationAt: DateTime.makeUnsafe(at),
    services: (sequence) => queries(input.stored[sequence - 1] ?? input.stored.at(-1) ?? input.stored[0]),
  });
  const run = (request: Record<string, Schema.Json> = {}) =>
    Schema.decodeUnknownEffect(ContentMediaCurrentRequestSchema)({
      contentId,
      context: {},
      variantId,
      ...request,
    }).pipe(
      Effect.orDie,
      Effect.flatMap((decoded) =>
        runContentMediaCurrent(decoded, {
          access: {},
          call: standIn.call,
          execution: {
            compositionRevision: 'composition-revision-1',
            identity: RequestExecutionSchema.make({ via: 'person' }),
            operationKey: 'commerce.content.api.content-media-current',
            owningModuleKey: 'commerce.content',
          },
          readKey: 'commerce.content.api.content-media-current',
          scope,
          transaction: standIn.transaction,
        }),
      ),
    );
  return {
    run,
    /** The calls made to Core Media; the Storefront question is not one of them. */
    coreCalls: () => standIn.steps.filter((step) => step.kind === 'call' && step.name === 'ownerCurrent'),
    steps: () => standIn.steps.map((step) => (step.kind === 'call' ? { input: step.input } : step.kind)),
  };
};

const current = { page: published(firstRevision) };
const placedAt = (blockId: string, resourceId: string, state: string, holder: 'block' | 'page' = 'page') => ({
  assetRef: assetRef(resourceId),
  blockId,
  revisionId: holder === 'page' ? firstRevision : blockRevision,
  state,
  variantId: holder === 'page' ? variantId : blockVariantId,
});

/** The read fails with this tagged error, and with this status where the error states one. */
const expectRefusal = <Success, Failure, Services>(
  read: Effect.Effect<Success, Failure, Services>,
  tag: 'ReadHandlerNotFound' | 'ReadHandlerUnavailable' | 'ReadPolicyDenied',
  httpStatus?: number,
) =>
  Effect.gen(function* refusedRead() {
    const failure = yield* Effect.flip(read);
    expect(Predicate.isTagged(failure, tag)).toBe(true);
    expect(Predicate.hasProperty(failure, 'httpStatus') ? failure.httpStatus : undefined).toBe(httpStatus);
  });

it.layer(StorefrontContextVerifierLive.pipe(Layer.provide(nodeCryptoLayer)))('Content media Current read', (suite) => {
  suite.effect(
    'states every placement of the published page and its placed block, in place, asking Core with no transaction open',
    () =>
      Effect.gen(function* placements() {
        const read = harness({ stored: [current] });
        const answer = yield* read.run();
        expect(answer.result).toEqual({
          contentId,
          placements: [
            placedAt('top', assetA, 'AVAILABLE'),
            placedAt('inner', assetB, 'AVAILABLE', 'block'),
            placedAt('bottom', assetA, 'AVAILABLE'),
          ],
          revisionId: firstRevision,
          variantId,
        });
        expect(answer.evidence).toEqual({ resultCount: 3 });
        expect(read.steps()).toEqual([
          'begin',
          'end',
          { input: { mediaAssetRefs: [assetRef(assetA), assetRef(assetB)] } },
          'begin',
          'end',
        ]);
      }),
  );

  suite.effect('says forbidden per placement when the requester may not ask Core', () =>
    Effect.gen(function* forbidden() {
      const read = harness({ core: () => CallForbiddenSchema.make({ reason: 'denied' }), stored: [current] });
      expect((yield* read.run()).result.placements.map(({ state }) => state)).toEqual([
        'FORBIDDEN',
        'FORBIDDEN',
        'FORBIDDEN',
      ]);
    }),
  );

  suite.effect('is unavailable, never empty, when Core gives no answer', () =>
    Effect.gen(function* down() {
      const read = harness({
        core: () => CallUnavailableSchema.make({ reason: 'down', retryable: true }),
        stored: [current],
      });
      yield* expectRefusal(read.run(), 'ReadHandlerUnavailable');
    }),
  );

  suite.effect('reads its placements again when a change lands while they are read', () =>
    Effect.gen(function* settles() {
      const read = harness({ stored: [{ ...current, positions: [1, 2, 2] }, current] });
      expect((yield* read.run()).result.placements).toHaveLength(3);
    }),
  );

  suite.effect('is unavailable, asking Core about nothing, while changes keep landing', () =>
    Effect.gen(function* restless() {
      const read = harness({ stored: [{ ...current, positions: [1, 2, 3, 4] }] });
      yield* expectRefusal(read.run(), 'ReadHandlerUnavailable');
      expect(read.coreCalls()).toEqual([]);
    }),
  );

  suite.effect('is unavailable when the page or a placed block publishes another revision while Core answered', () =>
    Effect.gen(function* moved() {
      const changes: readonly Stored[] = [
        { page: published(secondRevision) },
        { page: { state: 'WITHDRAWN' } },
        { ...current, block: published(laterBlockRevision) },
        { ...current, block: { state: 'WITHDRAWN' } },
      ];
      for (const after of changes) {
        yield* expectRefusal(harness({ stored: [current, after] }).run(), 'ReadHandlerUnavailable');
      }
    }),
  );

  suite.effect('states no placement of a block that publishes nothing', () =>
    Effect.gen(function* emptySlot() {
      const read = harness({ stored: [{ ...current, block: { state: 'NEVER_PUBLISHED' } }] });
      expect((yield* read.run()).result.placements.map(({ blockId }) => blockId)).toEqual(['top', 'bottom']);
    }),
  );

  suite.effect('answers a published page without media with no placement and without asking Core', () =>
    Effect.gen(function* noMedia() {
      const read = harness({ stored: [{ ...current, pageDocument: textOnly }] });
      expect((yield* read.run()).result.placements).toEqual([]);
      expect(read.steps()).toEqual(['begin', 'end', 'begin', 'end']);
    }),
  );

  suite.effect(
    'refuses a page that publishes nothing, a missing record and another scope, asking Core about nothing',
    () =>
      Effect.gen(function* refused() {
        const retail = { ...current, scope: { channel: 'B2C', kind: 'CHANNEL' } } as const;
        for (const [stored, request, tag, httpStatus] of [
          [{ page: { state: 'NEVER_PUBLISHED' } }, {}, 'ReadPolicyDenied', 409],
          [{ page: { state: 'WITHDRAWN' } }, {}, 'ReadPolicyDenied', 409],
          [current, { variantId: blockVariantId }, 'ReadHandlerNotFound', undefined],
          [retail, {}, 'ReadPolicyDenied', 422],
          [retail, { context: { channel: 'B2B' } }, 'ReadPolicyDenied', 422],
        ] as const) {
          const read = harness({ stored: [stored] });
          yield* expectRefusal(read.run(request), tag, httpStatus);
          expect(read.steps().filter(Predicate.isObject)).toEqual([]);
        }
        const inChannel = harness({ stored: [retail] });
        expect((yield* inChannel.run({ context: { channel: 'B2C' } })).result.placements).toHaveLength(3);
      }),
  );

  suite.effect('answers a Storefront context only while its owner confirms it', () =>
    Effect.gen(function* storefront() {
      const context = { channel: 'B2C', storefrontAppId: 'shop-cz' };
      for (const [answer, expected] of [
        ['OWNER_UNAVAILABLE', 'ReadHandlerUnavailable'],
        ['NOT_ELIGIBLE', 'ReadHandlerNotFound'],
      ] as const) {
        const read = harness({ stored: [current], storefront: answer });
        yield* expectRefusal(read.run({ context }), expected);
        expect(read.coreCalls()).toEqual([]);
      }
      const confirmed = harness({ stored: [current], storefront: 'ELIGIBLE' });
      expect((yield* confirmed.run({ context })).result.placements).toHaveLength(3);
    }),
  );
});
