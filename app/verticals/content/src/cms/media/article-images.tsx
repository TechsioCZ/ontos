import { Button } from '@techsio/ui-kit/atoms/button';
import { useState } from 'react';
import type { ArticleDraft, ImageField } from '../article-model.ts';
import { ImageFieldSchema, sharingImage, withArticleImage } from '../article-model.ts';
import { MediaDialog, Preview } from './media-dialog.tsx';
import type { Placement } from './placement.ts';

const titles = { coverImage: 'Titulní obrázek', ogImage: 'Obrázek pro sdílení' };
const quiet = { appearance: 'ghost', severity: 'secondary', size: 'sm', type: 'button' } as const;
interface Props {
  readonly draft: ArticleDraft;
  readonly onChange: (draft: ArticleDraft) => void;
}
export const ArticleImages = ({ draft, onChange }: Props) => {
  const [editing, setEditing] = useState<ImageField | null>(null);
  const current = editing === null ? undefined : draft.extra[editing];
  const original: Placement | undefined =
    current === undefined ? undefined : { ...current, blockId: 'image', type: 'mediaPlacement' };
  return (
    <>
      {ImageFieldSchema.literals.map((field) => {
        const image = field === 'coverImage' ? (draft.pendingCover ?? draft.extra.coverImage) : draft.extra.ogImage;
        const sharing = field === 'ogImage';
        const pickLabel = sharing ? 'Vybrat jiný obrázek' : 'Vybrat obrázek';
        return (
          <section className="flex flex-col items-start gap-100 text-sm" key={field}>
            <h3 className="font-medium">{titles[field]}</h3>
            {image === undefined ? (
              sharing && (
                <p className="text-fg-secondary">
                  {sharingImage(draft) === undefined
                    ? 'Po přidání titulního obrázku se použije i pro sdílení.'
                    : 'Použije se titulní obrázek.'}
                </p>
              )
            ) : (
              <>
                <Preview
                  alt={image.alt}
                  asset={'assetRef' in image ? image.assetRef : image.file}
                  key={'assetRef' in image ? image.assetRef.resourceId : 'local'}
                />
                <p className="text-fg-secondary break-words max-w-full">{image.alt}</p>
              </>
            )}
            <div className="flex flex-wrap gap-50">
              <Button {...quiet} onClick={() => setEditing(field)}>
                {image === undefined ? pickLabel : 'Upravit nebo nahradit'}
              </Button>
              {image !== undefined && (
                <Button {...quiet} onClick={() => onChange(withArticleImage(draft, field, null))}>
                  {sharing && draft.extra.coverImage !== undefined ? 'Použít titulní obrázek' : 'Odebrat'}
                </Button>
              )}
            </div>
          </section>
        );
      })}
      {editing !== null && (
        <MediaDialog
          metadataTitle={titles[editing]}
          {...(editing === 'coverImage' && {
            cover: {
              apply: (pendingCover) => {
                onChange({ ...draft, pendingCover });
                setEditing(null);
              },
              pending: draft.pendingCover,
            },
          })}
          {...(original !== undefined && { original })}
          existing={draft.body.filter((block) => block.type === 'mediaPlacement' && 'assetRef' in block)}
          onApply={(block) => {
            if ('assetRef' in block && block.alt !== undefined) {
              onChange(withArticleImage(draft, editing, { alt: block.alt, assetRef: block.assetRef }));
              setEditing(null);
            }
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
};
