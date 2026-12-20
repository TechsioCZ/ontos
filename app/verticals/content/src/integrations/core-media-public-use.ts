import type { PublishedContent } from '@app/content-contracts/published-projection';
import { ASSET_PUBLIC_USE_MAX_REFS } from '@app/core-runtime/media/public-use-contract';
import type {
  AssetPublicUseRequestSchema,
  AssetPublicUseResponseSchema,
  PublicMediaId,
} from '@app/core-runtime/media/public-use-contract';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect, Option } from 'effect';

type Blocks = PublishedContent['blocks'];
type Block = Blocks[number];
type Placement = Extract<Block, { readonly type: 'mediaPlacement' }>;
type AssetRef = Placement['assetRef'];
type AssetPublicUseRequest = typeof AssetPublicUseRequestSchema.Type;
type AssetPublicUseResponse = typeof AssetPublicUseResponseSchema.Type;

/** Every media placement of the text, those inside a published named block included, in reading order. */
const placementsOf = (blocks: Blocks): readonly Placement[] =>
  blocks.flatMap((block) => {
    if (block.type === 'mediaPlacement') {
      return [block];
    }
    return block.type === 'blockReference' && block.content.status === 'PUBLISHED'
      ? placementsOf(block.content.blocks)
      : [];
  });

/** The distinct assets the text places, as many as one public-use question names. */
export const placedAssetRefs = (blocks: Blocks): readonly AssetRef[] =>
  [...new Map(placementsOf(blocks).map(({ assetRef }) => [assetRef.resourceId, assetRef])).values()].slice(
    0,
    ASSET_PUBLIC_USE_MAX_REFS,
  );

/** The same blocks, each placement of a named asset carrying its public id. */
export const withPublicIds = (blocks: Blocks, publicIds: ReadonlyMap<string, PublicMediaId>): Blocks => {
  const marked = <Placed extends Placement>(placement: Placed) => {
    const publicId = publicIds.get(placement.assetRef.resourceId);
    return publicId === undefined ? placement : { ...placement, publicId };
  };
  return blocks.map((block) => {
    if (block.type === 'mediaPlacement') {
      return marked(block);
    }
    if (block.type !== 'blockReference' || block.content.status !== 'PUBLISHED') {
      return block;
    }
    const placed = block.content.blocks.map((part) => (part.type === 'mediaPlacement' ? marked(part) : part));
    return { ...block, content: { ...block.content, blocks: placed } };
  });
};

/** The blocks with the public ids Core Media answered; without an answer they are exactly as they were. */
export const answerPublicUse = Effect.fnUntraced(function* answerPublicUse<Failure, Requirements>(
  blocks: Blocks,
  storefrontApplicationId: string | undefined,
  ask: (request: AssetPublicUseRequest) => Effect.Effect<CallOutcome<AssetPublicUseResponse>, Failure, Requirements>,
) {
  const mediaAssetRefs = placedAssetRefs(blocks);
  if (mediaAssetRefs.length === 0) {
    return { blocks, mediaPublicUse: 'ANSWERED' as const };
  }
  const outcome = yield* ask(
    storefrontApplicationId === undefined ? { mediaAssetRefs } : { mediaAssetRefs, storefrontApplicationId },
  );
  const answered = callAnswer(outcome);
  if (Option.isNone(answered)) {
    yield* Effect.logWarning('Core Media gave no public-use answer; published Content is answered without public ids', {
      outcome: outcome._tag,
    });
    return { blocks, mediaPublicUse: 'UNAVAILABLE' as const };
  }
  const publicIds = new Map(
    answered.value.entries.flatMap(({ publicId, resourceRef }) =>
      publicId === undefined ? [] : [[resourceRef.resourceId, publicId] as const],
    ),
  );
  return { blocks: withPublicIds(blocks, publicIds), mediaPublicUse: 'ANSWERED' as const };
});
