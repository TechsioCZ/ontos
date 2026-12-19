import { FormInput, Switch } from '@app/admin-ui/form-controls';
import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Dialog } from '@techsio/ui-kit/molecules/dialog';
import { Effect, Fiber, Option } from 'effect';
import { useEffect, useId, useState } from 'react';
import { browserRuntime } from '../../runtime/browser-effect-runtime.ts';
import { downloadImage } from './media-client.ts';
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

interface Props {
  readonly existing?: readonly Placement[];
  readonly onApply: (block: Placement) => void;
  readonly onClose: () => void;
  readonly original?: Placement;
}
export const MediaDialog = ({ existing, onApply, onClose, original }: Props) => {
  const id = useId();
  const [asset, setAsset] = useState<MediaAssetRef | undefined>(original?.assetRef);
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
        {original === undefined && existing !== undefined && existing.length > 0 && (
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
                  }}
                />
              ))}
            </div>
          </section>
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
