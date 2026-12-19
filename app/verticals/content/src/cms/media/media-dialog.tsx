import { useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { editorKey } from '../article-copy.ts';
import { MEDIA_IMAGE_LIMITS, MEDIA_IMAGE_MIME_TYPES } from '@app/core-runtime/media/image-contract';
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
import type { UploadStage } from './upload.ts';
import { uploadImage } from './upload.ts';
import { captionOf, describePlacement } from './placement.ts';
import type { Placement } from './placement.ts';

export const ArticleMediaOwner = createContext<MediaOwner | null>(null);
interface PreviewProps {
  readonly alt: string;
  readonly asset: MediaAssetRef;
  readonly pick?: () => void;
}
export const Preview = ({ alt, asset, pick }: PreviewProps) => {
  const [url, setUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const { resourceId } = asset;
  const variantId = use(ArticleMediaOwner)?.variantId;
  useEffect(() => {
    if (variantId === undefined) {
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
  if (url === null) {
    return <span>Načítám náhled…</span>;
  }
  return (
    <div className="flex flex-col gap-100">
      <img
        alt={alt}
        className="max-h-64 max-w-full object-contain"
        onError={() => setFailure('Soubor nelze zobrazit jako obrázek.')}
        onLoad={() => setLoaded(true)}
        src={url}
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
  readonly existing?: readonly Placement[];
  readonly metadataTitle?: string;
  readonly onApply: (block: Placement) => void;
  readonly onClose: () => void;
  readonly original?: Placement;
}
const useUpload = (original: Placement | undefined, owner: MediaOwner | null) => {
  const contentId = owner?.contentId;
  const variantId = owner?.variantId;
  const [file, setFile] = useState<File | null>(null);
  const [asset, setAsset] = useState<MediaAssetRef | undefined>(original?.assetRef);
  const [stage, setStage] = useState<UploadStage | 'error' | 'denied' | null>(null);
  useEffect(() => {
    if (file === null || contentId === undefined || variantId === undefined) {
      return constVoid;
    }
    const fiber = browserRuntime.runFork(
      uploadImage(file, (image) => storeImage({ contentId, variantId }, image), setStage).pipe(
        Effect.match({
          onFailure: (error) => setStage(error === 'forbidden' ? 'denied' : 'error'),
          onSuccess: setAsset,
        }),
      ),
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [file, contentId, variantId]);
  const busy = stage !== null && stage !== 'error' && stage !== 'denied' && stage !== 'ready';
  const selectFile = (selected: File | null) => {
    if (busy || selected === null) {
      return;
    }
    setAsset(undefined);
    setStage('reading');
    setFile(selected);
  };
  return { asset, busy, selectFile, setAsset, setFile, setStage, stage };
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
export const MediaDialog = ({ existing, metadataTitle, onApply, onClose, original }: Props) => {
  const { t } = useModernI18n();
  const id = useId();
  const owner = use(ArticleMediaOwner);
  const { asset, busy, selectFile, setAsset, setFile, setStage, stage } = useUpload(original, owner);
  const [alt, setAlt] = useState(original?.alt ?? '');
  const [decorative, setDecorative] = useState(original?.decorative === true);
  const [caption, setCaption] = useState(original === undefined ? '' : captionOf(original));
  const result =
    asset === undefined
      ? Option.none<Placement>()
      : describePlacement(
          original === undefined
            ? {
                assetRef: asset,
                blockId: 'image',
                type: 'mediaPlacement',
              }
            : { ...original, assetRef: asset },
          { alt, caption, decorative },
        );
  return (
    <Dialog
      actions={
        <Button
          disabled={Option.isNone(result)}
          onClick={() => {
            if (Option.isSome(result)) {
              onApply(result.value);
            }
          }}
          type="button"
        >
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
            {owner === null ? (
              <p>Nejdříve uložte koncept článku, pak můžete nahrát obrázek.</p>
            ) : (
              <FileUpload
                accept={[...MEDIA_IMAGE_MIME_TYPES]}
                acceptedFiles={[]}
                disabled={busy}
                maxFiles={1}
                maxFileSize={MEDIA_IMAGE_LIMITS.fullMaxBytes}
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
                      asset={block.assetRef}
                      key={block.blockId}
                      pick={() => {
                        setAsset(block.assetRef);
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
        {asset !== undefined && <Preview alt={decorative ? '' : alt} asset={asset} key={asset.resourceId} />}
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
