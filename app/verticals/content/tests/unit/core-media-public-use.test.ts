import { PublishedContentSchema } from '@app/content-contracts/published-projection';
import type { AssetPublicUseRequestSchema, PublicMediaId } from '@app/core-runtime/media/public-use-contract';
import { PublicMediaIdSchema } from '@app/core-runtime/media/public-use-contract';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  assetRef,
  blockVariantRef,
  contentRef,
  uuid,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { answerPublicUse, placedAssetRefs } from '../../src/integrations/core-media-public-use.ts';

const decodeBlocks = Schema.decodeUnknownSync(PublishedContentSchema.fields.blocks, { onExcessProperty: 'error' });

const image = (blockId: string, asset: number) => ({
  assetRef: assetRef(asset),
  blockId,
  subjects: [],
  type: 'mediaPlacement',
});

const slot = <SlotContent>(blockId: string, content: SlotContent) => ({
  blockId,
  blockVariantRef: blockVariantRef(),
  content,
  contentRef: contentRef(),
  subjects: [],
  type: 'blockReference',
});

const named = (...blocks: readonly object[]) => ({
  blocks,
  revisionRef: { ...contentRef(), resourceType: 'commerce.content.content-revision' },
  status: 'PUBLISHED',
  title: 'Named',
  titleSubjects: [],
});

/** One asset placed on the page and again inside a named block, one only inside it, and a slot that shows nothing. */
const blocks = decodeBlocks([
  image('first', 1),
  slot('named', named(image('again', 1), image('inner', 2))),
  slot('empty', { reason: 'WITHDRAWN', status: 'UNAVAILABLE' }),
  image('last', 3),
]);

const publicId = (index: number): PublicMediaId => PublicMediaIdSchema.make(uuid(index));

type Request = typeof AssetPublicUseRequestSchema.Type;

/** Core Media publishing the first two assets only; `asked` keeps every question. */
const publishing = (asked: Request[]) => (request: Request) => {
  asked.push(request);
  const entries = request.mediaAssetRefs.map((resourceRef) => {
    if (resourceRef.resourceId === uuid(1)) {
      return { publicId: publicId(101), resourceRef };
    }
    return resourceRef.resourceId === uuid(2) ? { publicId: publicId(102), resourceRef } : { resourceRef };
  });
  return Effect.succeed({ _tag: 'Ok' as const, value: { entries } });
};

describe('Core Media public use of published Content', () => {
  it.effect('asks once, each asset once, and states the id on every place of a published asset', () =>
    Effect.gen(function* marked() {
      const asked: Request[] = [];
      const answer = yield* answerPublicUse(blocks, uuid(50), publishing(asked));

      expect(asked).toEqual([
        { mediaAssetRefs: [assetRef(1), assetRef(2), assetRef(3)], storefrontApplicationId: uuid(50) },
      ]);
      expect(answer.mediaPublicUse).toBe('ANSWERED');
      expect(answer.blocks).toMatchObject([
        { publicId: publicId(101) },
        { content: { blocks: [{ publicId: publicId(101) }, { publicId: publicId(102) }] } },
        { content: { status: 'UNAVAILABLE' } },
        { blockId: 'last' },
      ]);
      expect(answer.blocks[3]).not.toHaveProperty('publicId');
    }),
  );

  it.effect('leaves the text as it was, with no id anywhere, when Core Media gives no answer', () =>
    Effect.gen(function* unanswered() {
      for (const outcome of [
        { _tag: 'Unavailable' as const, reason: 'down', retryable: true },
        { _tag: 'Forbidden' as const, reason: 'refused' },
      ]) {
        const answer = yield* answerPublicUse(blocks, undefined, () => Effect.succeed(outcome));
        expect(answer).toEqual({ blocks, mediaPublicUse: 'UNAVAILABLE' });
        expect(JSON.stringify(answer.blocks)).not.toContain('publicId');
      }
    }),
  );

  it.effect('asks nothing for a text that places no media', () =>
    Effect.gen(function* nothing() {
      const asked: Request[] = [];
      const answer = yield* answerPublicUse(decodeBlocks([]), undefined, publishing(asked));
      expect(asked).toEqual([]);
      expect(answer).toEqual({ blocks: [], mediaPublicUse: 'ANSWERED' });
    }),
  );

  it('names at most the first hundred distinct assets', () => {
    const many = decodeBlocks(Array.from({ length: 120 }, (_, index) => image(`b${index}`, index + 1)));
    const refs = placedAssetRefs(many);
    expect(refs).toHaveLength(100);
    expect(refs.at(-1)).toEqual(assetRef(100));
  });
});
