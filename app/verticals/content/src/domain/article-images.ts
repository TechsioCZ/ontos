import type { ContentDocument } from '@app/content-contracts/document';
import type { publicDocument } from './public-projection.ts';
import type { Option } from 'effect';

export const articleImageTarget = (resourceId: string) => ({
  linkKind: 'article-image',
  moduleKey: 'commerce.content',
  resourceId,
  resourceType: 'commerce.content.content-variant',
  tenantOnly: true as const,
});

export const articleAssets = ({ blocks, coverImage, ogImage }: ContentDocument) => [
  ...blocks.flatMap((block) => (block.type === 'mediaPlacement' ? [block.assetRef] : [])),
  ...[coverImage, ogImage].flatMap((image) => (image === undefined ? [] : [image.assetRef])),
];

export const projectImages = (
  document: ContentDocument,
  blocks: Option.Option.Value<ReturnType<typeof publicDocument>>['blocks'],
  images: readonly { height: number | null; id: string; width: number | null }[],
  address: { language: string; revisionId: string; useKey: string; variantId: string },
) => {
  const byId = new Map(images.map((image) => [image.id, image]));
  const imageOf = (placement?: { alt?: string; assetRef: { resourceId: string } }) => {
    if (placement === undefined) {
      return null;
    }
    const image = byId.get(placement.assetRef.resourceId);
    if (image === undefined || image.width === null || image.height === null) {
      return null;
    }
    const { language, revisionId, useKey, variantId } = address;
    return {
      alt: placement.alt ?? '',
      height: image.height,
      path: `/obrazky/clanky/${useKey}/${language}/${variantId}/${revisionId}/${image.id}/full`,
      width: image.width,
    };
  };
  const coverImage = imageOf(document.coverImage);
  const ogImage = imageOf(document.ogImage);
  return {
    ...(coverImage && { coverImage }),
    ...(ogImage && { ogImage }),
    blocks: blocks.map((block) => {
      if (block.type !== 'mediaPlacement') {
        return block;
      }
      const image = imageOf(block);
      return image === null ? block : { ...block, image };
    }),
  };
};
