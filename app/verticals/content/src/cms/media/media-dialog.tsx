import { HttpClientError } from 'effect/http';
import { constVoid } from 'effect/Function';
import { FileUpload, FormInput, Switch } from '@app/admin-ui/form-controls';
import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Dialog } from '@techsio/ui-kit/molecules/dialog';
import { Effect, Fiber, Option } from 'effect';
import { useEffect, useId, useState } from 'react';
import { browserRuntime } from '../../runtime/browser-effect-runtime.ts';
import { downloadImage, ImageType, uploadImage } from './media-client.ts';
import type { UploadStage } from './media-client.ts';
import { captionOf, describePlacement } from './placement.ts';
import type { Placement } from './placement.ts';

interface PreviewProps {
  readonly alt: string;
  readonly asset: MediaAssetRef;
  readonly pick?: () => void;
}
export const Preview = ({ alt, asset, pick }: PreviewProps) => {
  const [url, setUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const { resourceId, tenantId } = asset;
  useEffect(() => {
    let source: string | undefined;
    const fiber = browserRuntime.runFork(
      downloadImage({ moduleId: 'core.media', resourceId, resourceType: 'core.media.asset', tenantId }).pipe(
        Effect.match({
          onFailure: (error) =>
            setFailure(error.response?.status === 403 ? 'Nemáte oprávnění k náhledu.' : 'Náhled není dostupný.'),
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
  }, [resourceId, tenantId]);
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
  reserving: 'Rezervuji místo…',
  uploading: 'Nahrávám a ověřuji obrázek…',
};
interface Props {
  readonly existing?: readonly Placement[];
  readonly onApply: (block: Placement) => void;
  readonly onClose: () => void;
  readonly original?: Placement;
}
const useUpload = (original: Placement | undefined) => {
  const [file, setFile] = useState<File | null>(null);
  const [asset, setAsset] = useState<MediaAssetRef | undefined>(original?.assetRef);
  const [stage, setStage] = useState<UploadStage | 'error' | 'denied' | null>(null);
  useEffect(() => {
    if (file === null) {
      return constVoid;
    }
    const fiber = browserRuntime.runFork(
      uploadImage(file, setStage).pipe(
        Effect.match({
          onFailure: (error) =>
            setStage(HttpClientError.isHttpClientError(error) && error.response?.status === 403 ? 'denied' : 'error'),
          onSuccess: setAsset,
        }),
      ),
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [file]);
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
  if (stage === 'denied') {
    return <p role="alert">Nemáte oprávnění k nahrání obrázku.</p>;
  }
  if (stage === 'error') {
    return <p role="alert">Obrázek se nepodařilo nahrát. Zkontrolujte soubor a oprávnění.</p>;
  }
  return stage === null ? null : (
    <output>
      {busy && <progress aria-label="Nahrávání" />} {stages[stage]}
    </output>
  );
};
export const MediaDialog = ({ existing, onApply, onClose, original }: Props) => {
  const id = useId();
  const { asset, busy, selectFile, setAsset, setFile, setStage, stage } = useUpload(original);
  const [alt, setAlt] = useState(original?.alt ?? '');
  const [decorative, setDecorative] = useState(original?.decorative === true);
  const [caption, setCaption] = useState(original === undefined ? '' : captionOf(original));
  const result =
    asset === undefined
      ? Option.none<Placement>()
      : describePlacement(
          original ?? {
            assetRef: asset,
            blockId: 'image',
            type: 'mediaPlacement',
          },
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
          {original === undefined ? 'Vložit obrázek' : 'Uložit změny'}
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
      title={original === undefined ? 'Vložit obrázek' : 'Upravit obrázek'}
    >
      <div className="flex flex-col gap-200">
        {original === undefined && (
          <>
            <FileUpload
              accept={[...ImageType.literals]}
              acceptedFiles={[]}
              disabled={busy}
              maxFiles={1}
              name="articleImage"
              onFileAccept={({ files }) => selectFile(files[0] ?? null)}
              onFileReject={() => {
                setAsset(undefined);
                setStage('error');
              }}
            >
              <FileUpload.Dropzone>
                <span>Přetáhněte obrázek (JPEG, PNG, WebP, GIF)</span>
                <FileUpload.Trigger>Vybrat soubor</FileUpload.Trigger>
              </FileUpload.Dropzone>
              <FileUpload.HiddenInput />
            </FileUpload>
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
        <Switch checked={decorative} name={`${id}-decorative`} onCheckedChange={setDecorative}>
          Dekorativní obrázek
        </Switch>
        {!decorative && (
          <FormInput
            id={`${id}-alt`}
            label="Alternativní text (povinný)"
            maxLength={1000}
            onChange={(event) => setAlt(event.target.value)}
            value={alt}
          />
        )}
        <FormInput
          id={`${id}-caption`}
          label="Popisek (nepovinný)"
          maxLength={10_000}
          onChange={(event) => setCaption(event.target.value)}
          value={caption}
        />
      </div>
    </Dialog>
  );
};
