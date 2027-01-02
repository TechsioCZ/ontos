import { useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { editorKey } from '../article-copy.ts';
import { constVoid } from 'effect/Function';
import { FileUpload, FormInput, Switch } from '@app/admin-ui/form-controls';
import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Dialog } from '@techsio/ui-kit/molecules/dialog';
import { Effect, Fiber, Option } from 'effect';
import { createContext, use, useEffect, useId, useState } from 'react';
import { browserRuntime } from '../../runtime/browser-effect-runtime.ts';
import { storeImage } from '../article-client.ts';
import type { MediaOwner } from '../article-client.ts';
import { downloadImage } from './media-client.ts';
import type { PendingCover } from '../article-model.ts';
import type { PreparedImage, UploadStage } from './upload.ts';
import { articleImageConstraints, prepareImage, uploadImage } from './upload.ts';
import { captionOf, describePlacement } from './placement.ts';
import type { Description, Placement } from './placement.ts';

export const ArticleMediaOwner = createContext<MediaOwner | null>(null);
interface PreviewProps {
  readonly alt: string;
  readonly asset: MediaAssetRef | PreparedImage;
  readonly pick?: () => void;
}
export const Preview = ({ alt, asset, pick }: PreviewProps) => {
  const [url, setUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const resourceId = 'resourceId' in asset ? asset.resourceId : undefined;
  const variantId = use(ArticleMediaOwner)?.variantId;
  useEffect(() => {
    if (variantId === undefined || resourceId === undefined) {
      return constVoid;
    }
    let source: string | undefined;
    const fiber = browserRuntime.runFork(
      downloadImage(variantId, resourceId).pipe(
        Effect.match({
          onFailure: (error) =>
            setFailure(error === 'forbidden' ? 'Nemáte oprávnění k náhledu.' : 'Náhled není dostupný.'),
          onSuccess: (blob) => {
            source = URL.createObjectURL(blob);
            setUrl(source);
          },
        }),
      ),
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
      if (source !== undefined) {
        URL.revokeObjectURL(source);
      }
    };
  }, [resourceId, variantId]);
  if (failure !== null) {
    return <span>{failure}</span>;
  }
  const source = 'src' in asset ? asset.src : url;
  if (source === null) {
    return <span>Načítám náhled…</span>;
  }
  return (
    <div className="flex flex-col gap-100">
      <img
        alt={alt}
        className="max-h-64 max-w-full object-contain"
        onError={() => setFailure('Soubor nelze zobrazit jako obrázek.')}
        onLoad={() => setLoaded(true)}
        src={source}
      />
      {pick !== undefined && (
        <Button disabled={!loaded} onClick={pick} type="button">
          Použít obrázek
        </Button>
      )}
    </div>
  );
};

const stages = {
  reading: 'Připravuji soubor…',
  ready: 'Obrázek byl nahrán.',
  uploading: 'Nahrávám a ověřuji obrázek…',
};
interface Props {
  readonly cover?: {
    readonly apply: (cover: PendingCover) => void;
    readonly pending: PendingCover | null;
  };
  readonly existing?: readonly Placement[];
  readonly metadataTitle?: string;
  readonly onApply: (block: Placement) => void;
  readonly onClose: () => void;
  readonly original?: Placement;
}
const selectImage = Effect.fn('ArticleMedia.select')(function* selectArticleImage(
  file: File,
  owner: MediaOwner | null,
  progress: (stage: UploadStage) => void,
) {
  if (owner === null) {
    return yield* prepareImage(file);
  }
  return yield* uploadImage(file, (image) => storeImage(owner, image), progress);
});

const assetOf = (block: Placement) => ('pending' in block ? block.pending : block.assetRef);

const useUpload = ({ cover, metadataTitle, original }: Props, owner: MediaOwner | null) => {
  const local = cover !== undefined || metadataTitle === undefined;
  const contentId = local ? undefined : owner?.contentId;
  const variantId = local ? undefined : owner?.variantId;
  const [alt, setAlt] = useState(cover?.pending?.alt ?? original?.alt ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [asset, setAsset] = useState<MediaAssetRef | PreparedImage | undefined>(
    cover?.pending?.file ?? (original && assetOf(original)),
  );
  const [stage, setStage] = useState<UploadStage | 'error' | 'denied' | null>(null);
  useEffect(() => {
    if (file === null) {
      return constVoid;
    }
    const target = contentId === undefined || variantId === undefined ? null : { contentId, variantId };
    const fiber = browserRuntime.runFork(
      Effect.match(selectImage(file, target, setStage), {
        onFailure: (error) => setStage(error === 'forbidden' ? 'denied' : 'error'),
        onSuccess: (selection) => {
          setAsset(selection);
          if ('image' in selection) {
            setStage(null);
          }
        },
      }),
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [file, contentId, variantId]);
  const busy = stage === 'reading' || stage === 'uploading';
  const selectFile = (selected: File | null) => {
    if (busy || selected === null) {
      return;
    }
    setAsset(undefined);
    setStage('reading');
    setFile(selected);
  };
  return {
    alt,
    asset,
    busy,
    requiresOwner: !local && owner === null,
    selectFile,
    setAlt,
    setAsset,
    setFile,
    setStage,
    stage,
  };
};
const UploadStatus = ({ busy, stage }: Pick<ReturnType<typeof useUpload>, 'busy' | 'stage'>) => {
  const { t } = useModernI18n();
  if (stage === 'denied') {
    return <p role="alert">Nemáte oprávnění k nahrání obrázku.</p>;
  }
  if (stage === 'error') {
    return <p role="alert">Obrázek se nepodařilo nahrát. Zkontrolujte soubor a oprávnění.</p>;
  }
  return stage === null ? null : (
    <output>
      {busy && <progress aria-label={t(editorKey('fields.uploading'))} />} {stages[stage]}
    </output>
  );
};
const actionLabel = (metadataTitle: string | undefined, original: Placement | undefined) => {
  if (metadataTitle !== undefined) {
    return 'Použít obrázek';
  }
  return original === undefined ? 'Vložit obrázek' : 'Uložit změny';
};
const applySelection = (
  { cover, onApply, original }: Props,
  asset: MediaAssetRef | PreparedImage,
  fields: Description,
) => {
  if ('image' in asset && cover !== undefined) {
    const alt = fields.alt.trim();
    return alt === '' ? undefined : () => cover.apply({ alt, file: asset });
  }
  const base = original ?? { blockId: 'image', type: 'mediaPlacement' as const };
  const result = describePlacement(
    'image' in asset ? { ...base, pending: asset } : { ...base, assetRef: asset },
    fields,
  );
  return Option.isSome(result) ? () => onApply(result.value) : undefined;
};

export const MediaDialog = (props: Props) => {
  const { existing, metadataTitle, onClose, original } = props;
  const { t } = useModernI18n();
  const id = useId();
  const owner = use(ArticleMediaOwner);
  const { alt, asset, busy, requiresOwner, selectFile, setAlt, setAsset, setFile, setStage, stage } = useUpload(
    props,
    owner,
  );
  const [decorative, setDecorative] = useState(original?.decorative === true);
  const [caption, setCaption] = useState(original === undefined ? '' : captionOf(original));
  const apply = asset === undefined ? undefined : applySelection(props, asset, { alt, caption, decorative });
  return (
    <Dialog
      actions={
        <Button disabled={apply === undefined} onClick={apply} type="button">
          {actionLabel(metadataTitle, original)}
        </Button>
      }
      closeLabel="Zavřít"
      customTrigger
      onOpenChange={({ open }) => {
        if (!open) {
          onClose();
        }
      }}
      open
      title={metadataTitle ?? (original === undefined ? 'Vložit obrázek' : 'Upravit obrázek')}
    >
      <div className="flex flex-col gap-200">
        {(original === undefined || metadataTitle !== undefined) && (
          <>
            {requiresOwner ? (
              <p>Nejdříve uložte koncept článku, pak můžete nahrát obrázek.</p>
            ) : (
              <FileUpload
                accept={articleImageConstraints.accept}
                acceptedFiles={[]}
                disabled={busy}
                maxFiles={1}
                maxFileSize={articleImageConstraints.maxFileSize}
                name="articleImage"
                onFileAccept={({ files }) => {
                  if (metadataTitle !== undefined) {
                    setAlt('');
                  }
                  selectFile(files[0] ?? null);
                }}
                onFileReject={() => {
                  setAsset(undefined);
                  setStage('error');
                }}
              >
                <FileUpload.Dropzone>
                  <span>Přetáhněte obrázek (JPEG, PNG nebo WebP, nejvýše 5 MB)</span>
                  <FileUpload.Trigger>Vybrat soubor</FileUpload.Trigger>
                </FileUpload.Dropzone>
                <FileUpload.HiddenInput />
              </FileUpload>
            )}
            <UploadStatus busy={busy} stage={stage} />
            {!busy && existing !== undefined && existing.length > 0 && (
              <section>
                <h3>Obrázky v článku</h3>
                <div className="grid grid-cols-2 gap-200">
                  {existing.map((block) => (
                    <Preview
                      alt={block.alt ?? ''}
                      asset={assetOf(block)}
                      key={block.blockId}
                      pick={() => {
                        setAsset(assetOf(block));
                        if (metadataTitle !== undefined) {
                          setAlt(block.alt ?? '');
                        }
                        setStage(null);
                        setFile(null);
                      }}
                    />
                  ))}
                </div>
              </section>
            )}
          </>
        )}
        {asset !== undefined && (
          <Preview alt={decorative ? '' : alt} asset={asset} key={'resourceId' in asset ? asset.resourceId : 'local'} />
        )}
        {metadataTitle === undefined && (
          <Switch checked={decorative} name={`${id}-decorative`} onCheckedChange={setDecorative}>
            Dekorativní obrázek
          </Switch>
        )}
        {!decorative && (
          <FormInput
            id={`${id}-alt`}
            label={t(editorKey('fields.imageAlt'))}
            maxLength={1000}
            onChange={(event) => setAlt(event.target.value)}
            value={alt}
          />
        )}
        {metadataTitle === undefined && (
          <FormInput
            id={`${id}-caption`}
            label={t(editorKey('fields.imageCaption'))}
            maxLength={10_000}
            onChange={(event) => setCaption(event.target.value)}
            value={caption}
          />
        )}
      </div>
    </Dialog>
  );
};
