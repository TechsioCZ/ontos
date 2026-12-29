// The "E-shop a obrázky" tab: the product's pictures, its publication, address and availability reporting. All of it
// is one draft: the tab's Uložit saves the changed settings (one UpdateProduct) and the changed gallery (one
// ChangeProductImages `Set`), each against the catalog revision the draft was read at.
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Link } from '@techsio/ui-kit/atoms/link';
import { formatMoney, SectionCard } from '@app/admin-ui';
import { useAtomValue } from '@app/core-runtime/ui/form';
import { Match, Option } from 'effect';
import { useState } from 'react';
import { productHref } from '../../../../../shared/storefront-urls.ts';
import { AvailabilityBadge } from './product-eshop.tsx';
import type { PanelProps } from './product-eshop.tsx';
import { ArchiveSection, PublicationSection, RestoreSection } from './product-eshop-sections.tsx';
import {
  eshopCommandsOf,
  eshopDraftOf,
  eshopPartlyConfirmed,
  editableSlugsOf,
  slugInvalidOf,
  unsavedSlugOf,
} from './product-eshop-draft.ts';
import type { EshopDraft } from './product-eshop-draft.ts';
import { EshopForm, archiveReason, eshopDraft, useUpdateEshopImages, useSetEshopDraft } from './product-eshop-form.ts';
import { useProductLabel } from './product-form-labels.ts';
import { ProductImageGallery } from './product-image-gallery.tsx';
import type { StageImage } from './product-image-gallery.tsx';
import type { GalleryDraftOptions } from './product-image-gallery-draft.ts';
import { ProductTabSaveBar, useProductTabSave } from './product-tab-save.tsx';
import { SymmyLinkSection } from './symmy-link-section.tsx';
import { productVersionOf } from './products-api.ts';

export interface EshopPanelProps extends PanelProps {
  /** Turns a chosen file into the upload; the browser's image preparation by default. */
  readonly prepare?: GalleryDraftOptions['prepare'];
  readonly showTranslations: boolean;
  /** Stores an uploaded picture; the merchandise Action by default. */
  readonly stage?: StageImage | undefined;
}

const useEshopPanel = ({ onCommitted, onReload, product, revision, showTranslations }: EshopPanelProps) => {
  const k = useProductLabel();
  const form = Option.getOrElse(useAtomValue(eshopDraft), () => eshopDraftOf(product));
  const reason = useAtomValue(archiveReason);
  const setDraft = useSetEshopDraft();
  // The slug the server refused because another product uses it; editing the field clears the message.
  const [takenSlug, setTakenSlug] = useState<string | null>(null);
  const save = useProductTabSave<EshopDraft>({
    commandOf: (value, confirmed) => eshopCommandsOf(product.id, value, confirmed, showTranslations),
    // The business refusals of this save, named after the command the server refused: a slug another product already
    // uses (the settings), or a picture no longer available (the gallery). Settings that went through before a refused
    // gallery stay saved (`partlyConfirmed`), so their slug is never reported as taken.
    failureText: (outcome, value, refused) =>
      Option.liftPredicate(refused, () => outcome.reason === 'rejected').pipe(
        Option.flatMap((command) =>
          Match.value(command).pipe(
            Match.tag('ChangeProductImages', () => Option.some(k('gallery.saveRejected'))),
            Match.tag('UpdateProduct', () => {
              const typed = unsavedSlugOf(product, value, showTranslations);
              if (typed === undefined) {
                return Option.none<string>();
              }
              setTakenSlug(typed);
              return Option.some('Adresu produktu už používá jiný produkt. Zvolte jinou adresu, nic se neuložilo.');
            }),
            Match.orElse(() => Option.none<string>()),
          ),
        ),
        Option.getOrUndefined,
      ),
    isValid: (value) =>
      editableSlugsOf(value, showTranslations).every(
        (slug) => !slugInvalidOf(slug) && !(takenSlug !== null && takenSlug === slug.trim()),
      ),
    keepAs: `eshop:${product.id}`,
    onReload,
    onSaved: () => onCommitted('Nastavení e-shopu uloženo.'),
    partlyConfirmed: eshopPartlyConfirmed,
    // The archive reason is its own command's: putting a draft back keeps it as typed.
    reset: (next) => setDraft(next, reason),
    revision,
    server: eshopDraftOf(product),
    value: form,
    version: productVersionOf(product),
  });
  return { form, save, takenSlug };
};

/** The tab's contents; they render inside its form. */
const EshopPanelContent = (props: EshopPanelProps) => {
  const { t } = useModernI18n();
  const { canWrite, canWriteImages = false, onArchived, onCommitted, onReload, product, revision } = props;
  const { form, save, takenSlug } = useEshopPanel(props);
  const setImages = useUpdateEshopImages();
  const { published } = form;
  const storefrontHref = productHref(props.storefrontOrigin, product.slug);
  return (
    <>
      <ProductImageGallery
        canWrite={canWriteImages}
        images={form.images}
        onImagesChange={setImages}
        productId={product.id}
        productName={product.name}
        {...(props.prepare === undefined ? {} : { prepare: props.prepare })}
        stage={props.stage}
      />
      <SectionCard title={t('merchandise.ui.customerProductView')}>
        <div className="flex flex-wrap items-center gap-150">
          <span className="font-semibold text-lg tabular-nums">
            {product.grossPriceMinor === undefined
              ? 'cena není dostupná'
              : `${(product.variantRecords ?? []).length > 0 ? 'od ' : ''}${formatMoney(product.grossPriceMinor)}`}
          </span>
          <span className="text-fg-secondary text-sm">s DPH</span>
          <AvailabilityBadge value={product.availability} />
          {published && product.active ? (
            <Badge severity="info" size="sm">
              Zveřejněno v e-shopu
            </Badge>
          ) : (
            <Badge appearance="outline" severity="neutral" size="sm">
              Skryto v e-shopu
            </Badge>
          )}
          {storefrontHref !== undefined && (
            <Link className="ml-auto" external href={storefrontHref} target="_blank">
              Otevřít v e-shopu
            </Link>
          )}
        </div>
      </SectionCard>
      {canWrite && (
        <SymmyLinkSection onCommitted={onCommitted} onReload={onReload} product={product} revision={revision} />
      )}
      {canWrite && product.demoArchive === undefined && (
        <ArchiveSection
          onArchived={onArchived}
          onCommitted={onCommitted}
          onReload={onReload}
          product={product}
          revision={revision}
        />
      )}
      {canWrite && product.demoArchive !== undefined && (
        <RestoreSection onCommitted={onCommitted} onReload={onReload} product={product} revision={revision} />
      )}
      <PublicationSection
        canWrite={canWrite}
        showTranslations={props.showTranslations}
        slug={form.slug}
        slugEn={form.slugEn}
        slugSk={form.slugSk}
        sourceLocales={product.sourceLocales ?? []}
        takenSlug={takenSlug}
      />
      {/* The tab's one Save button, last: settings and pictures are saved together. */}
      {(canWrite || canWriteImages) && <ProductTabSaveBar active={props.active ?? true} save={save} />}
    </>
  );
};

export const EshopPanel = (props: EshopPanelProps) => (
  <EshopForm product={props.product}>
    <EshopPanelContent {...props} />
  </EshopForm>
);
