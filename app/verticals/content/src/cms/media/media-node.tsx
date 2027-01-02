import { Button } from '@techsio/ui-kit/atoms/button';
import { Node } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import type { NodeViewProps } from '@tiptap/react';
import { Option } from 'effect';
import { useState } from 'react';
import { MediaDialog, Preview } from './media-dialog.tsx';
import { captionOf, placementOf } from './placement.ts';

const MediaView = ({ deleteNode, node, updateAttributes }: NodeViewProps) => {
  const [editing, setEditing] = useState(false);
  const block = Option.getOrThrow(placementOf(node.attrs['original']));
  return (
    <NodeViewWrapper className="my-200 rounded-md border border-border-primary p-200" contentEditable={false}>
      <figure data-drag-handle="">
        <Preview
          alt={block.alt ?? ''}
          asset={'pending' in block ? block.pending : block.assetRef}
          key={'pending' in block ? block.blockId : block.assetRef.resourceId}
        />
        {block.caption !== undefined && <figcaption>{captionOf(block)}</figcaption>}
      </figure>
      <div className="flex gap-100">
        <Button onClick={() => setEditing(true)} type="button">
          Upravit obrázek
        </Button>
        <Button appearance="ghost" onClick={deleteNode} type="button">
          Odstranit obrázek
        </Button>
      </div>
      {editing && (
        <MediaDialog
          onApply={(original) => {
            updateAttributes({ original });
            setEditing(false);
          }}
          onClose={() => setEditing(false)}
          original={block}
        />
      )}
    </NodeViewWrapper>
  );
};
export const mediaPlacement = Node.create({
  addNodeView() {
    return ReactNodeViewRenderer(MediaView);
  },
  atom: true,
  draggable: true,
  group: 'block',
  name: 'mediaPlacement',
  renderHTML() {
    return ['figure', { contenteditable: 'false' }, 'Obrázek'];
  },
  selectable: true,
});
