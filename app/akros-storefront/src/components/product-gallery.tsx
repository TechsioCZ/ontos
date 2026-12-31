"use client";

import Image from "next/image";
import { useState } from "react";
import type { CatalogProduct } from "@/ontos/catalog-types";
import { useDictionary } from "@/ontos/market-context";
import { needsMediaSession } from "@/ontos/media-path";

type ProductGalleryProps = Pick<
  CatalogProduct,
  "imageSrc" | "imageAlt" | "name" | "additionalImageSrcs" | "secondaryImageSrc"
> & { business: boolean };

export const ProductGallery = ({ business, ...product }: ProductGalleryProps) => {
  const cs = useDictionary();
  const [selected, setSelected] = useState(product.imageSrc);
  const primary = { alt: product.imageAlt || product.name, src: product.imageSrc };
  const sources = [...new Set(product.additionalImageSrcs)].filter(
    (src) => src !== "" && src !== primary.src,
  );
  const alternatives = sources.map((src, index) => ({
    alt: `${product.name} – ${cs.product.imageNumber(index + 2)}`,
    src,
  }));
  const drawing = product.secondaryImageSrc;
  if (
    alternatives.length === 0 &&
    drawing !== undefined &&
    drawing !== "" &&
    drawing !== primary.src
  ) {
    alternatives.push({ alt: cs.product.technicalDrawing(product.name), src: drawing });
  }
  const active = alternatives.find((image) => image.src === selected) ?? primary;

  return (
    <div className="sf-product-detail__gallery">
      <div aria-atomic="true" aria-live="polite">
        <Image
          alt={active.alt}
          className="sf-product-detail__image sf-product-detail__image--primary"
          height={824}
          key={active.src}
          priority
          sizes="(max-width: 760px) 100vw, 50vw"
          src={active.src}
          unoptimized={needsMediaSession(active.src, business)}
          width={1000}
        />
      </div>
      {alternatives.length > 0 && (
        <div className="sf-product-detail__thumbnails">
          {alternatives.map((image) => {
            // Keep focus on the same button and put the original in the promoted image's slot.
            const { alt, src } = image === active ? primary : image;
            const privateImage = needsMediaSession(src, business);
            const thumbnail =
              privateImage &&
              (src.startsWith("/obrazky/") || src.startsWith("/novinky-z-erp/obrazky/"));
            return (
              <button
                className="cursor-pointer rounded-(--sf-product-detail-image-radius) focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--color-ring)"
                key={image.src}
                onClick={() => setSelected(src)}
                type="button"
              >
                <Image
                  alt={alt}
                  className="sf-product-detail__image sf-product-detail__image--thumbnail"
                  height={244}
                  loading="lazy"
                  sizes="148px"
                  src={thumbnail ? `${src}?velikost=nahled` : src}
                  unoptimized={privateImage}
                  width={296}
                />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
