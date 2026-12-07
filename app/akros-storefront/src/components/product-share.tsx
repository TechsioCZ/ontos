"use client";

import { useId, useRef, useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Input } from "@techsio/ui-kit/atoms/input";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { Popover } from "@techsio/ui-kit/molecules/popover";
import { Schema } from "effect";
import dynamic from "next/dynamic";
import { useOptionalBrand } from "@/brand/brand-context";
import { buildVariantDetailHref, buildVariantSelectionHref } from "@/lib/product-variant-links";
import { useDictionary, useStoreHref } from "@/ontos/market-context";

const VariantSelectionDialog = dynamic(async () => {
  const { VariantSelectionDialog: Dialog } = await import("./variant-selection-dialog");
  return Dialog;
});

const isShareError = Schema.is(Schema.instanceOf(Error));

export const ProductShare = ({
  productId,
  productName,
  productSlug,
  variantId,
}: {
  productId: string;
  productName: string;
  productSlug: string;
  variantId?: string;
}) => {
  const cs = useDictionary();
  const storeHref = useStoreHref();
  const brandName = useOptionalBrand()?.name;
  // The shared title names the store of this deployment (brand config), never a hard-coded brand.
  const shareTitle =
    brandName !== undefined && brandName !== "" ? `${productName} | ${brandName}` : productName;
  const hasVariant = variantId !== undefined && variantId !== "";
  const [open, setOpen] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<string[]>([]);
  const [url, setUrl] = useState("");
  const [message, setMessage] = useState("");
  const [manual, setManual] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const fallbackPending = useRef(false);
  const id = useId();
  const share = async (ids: string[]) => {
    // Shared links stay in the current market (`/sk/produkt/…`).
    const canonical = new URL(
      storeHref(
        hasVariant
          ? buildVariantDetailHref(productSlug, variantId)
          : buildVariantSelectionHref(productSlug, ids),
      ),
      window.location.origin,
    ).href;
    setUrl(canonical);
    setMessage("");
    setManual(false);
    if (navigator.share !== undefined) {
      try {
        await navigator.share({ title: shareTitle, url: canonical });
        return false;
      } catch (error) {
        if (isShareError(error) && error.name === "AbortError") {
          return false;
        }
      }
    }
    return true;
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setMessage(cs.productActions.linkCopied);
      setManual(false);
    } catch {
      setManual(true);
      setMessage(cs.productActions.copyUnavailable);
    }
  };
  return (
    <Popover
      ids={{ content: `${id}-content`, trigger: `${id}-trigger` }}
      onOpenChange={({ open: next }) => {
        setOpen(next);
        if (!next) {
          trigger.current?.focus();
        }
      }}
      open={open}
      placement="bottom-start"
      portalled={!hasVariant}
      size="md"
    >
      <Popover.Anchor className="inline-flex">
        <Button
          appearance="ghost"
          aria-controls={open ? `${id}-content` : undefined}
          aria-expanded={open || selecting}
          aria-haspopup="dialog"
          className="sf-product-actions__share hover:underline focus-visible:underline"
          icon="token-icon-sf-product-share"
          iconSize="sm"
          id={`${id}-trigger`}
          onClick={() => {
            void (async () => {
              setOpen(false);
              if (hasVariant) {
                setOpen(await share([variantId]));
              } else {
                setSelecting(true);
              }
            })();
          }}
          ref={trigger}
          severity="secondary"
          size="sm"
        >
          {cs.productActions.share}
        </Button>
      </Popover.Anchor>
      <Popover.Positioner className="sf-share-positioner">
        <Popover.Content className="sf-share-content">
          <Popover.Title>
            {hasVariant ? cs.productActions.shareVariant : cs.productActions.shareSelection}
          </Popover.Title>
          <Button
            appearance="outline"
            onClick={() => {
              void copy();
            }}
            severity="secondary"
            size="md"
          >
            {cs.productActions.copyLink}
          </Button>
          <LinkButton
            appearance="outline"
            href={`mailto:?subject=${encodeURIComponent(shareTitle)}&body=${encodeURIComponent(url)}`}
            severity="secondary"
            size="md"
          >
            {cs.productActions.email}
          </LinkButton>
          {message && <output>{message}</output>}
          {manual && (
            <Input
              aria-label={cs.productActions.linkToCopy}
              onFocus={(event) => event.currentTarget.select()}
              readOnly
              size="md"
              value={url}
            />
          )}
          <Button
            appearance="ghost"
            onClick={() => {
              setOpen(false);
              trigger.current?.focus();
            }}
            severity="secondary"
            size="sm"
          >
            {cs.productActions.close}
          </Button>
        </Popover.Content>
      </Popover.Positioner>
      {selecting && (
        <VariantSelectionDialog
          confirmLabel={cs.productActions.shareSelection}
          finalFocusEl={() => trigger.current}
          initialSelection={selection}
          onClose={() => {
            setSelecting(false);
            if (fallbackPending.current) {
              fallbackPending.current = false;
              // Wait for the chooser's focus trap to restore focus before opening the popover.
              requestAnimationFrame(() => {
                requestAnimationFrame(() => setOpen(true));
              });
            }
          }}
          onConfirm={async (selected, catalog) => {
            setSelection(selected.map((item) => item.id));
            fallbackPending.current = await share(
              catalog.product.hasVariants ? selected.map((item) => item.id) : [],
            );
          }}
          productId={productId}
          productName={productName}
          slug={productSlug}
          title={cs.productActions.shareVariants}
        />
      )}
    </Popover>
  );
};
