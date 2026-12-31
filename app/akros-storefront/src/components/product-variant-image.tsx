"use client";

import Image from "next/image";
import { useState } from "react";
import { useDictionary, useMarket } from "@/ontos/market-context";
import { imagePlaceholder, needsMediaSession } from "@/ontos/media-path";

/** The variant's own image, else the product image, else the neutral placeholder. */
export const ProductVariantImage = ({
  alt,
  fallback,
  preview = false,
  src,
}: {
  alt: string;
  fallback: string;
  preview?: boolean;
  src?: string;
}) => {
  const cs = useDictionary();
  const market = useMarket();
  const [failed, setFailed] = useState<string[]>([]);
  const image = [src, fallback, imagePlaceholder].find(
    (candidate): candidate is string =>
      candidate !== undefined && candidate !== "" && !failed.includes(candidate),
  );
  return image === undefined ? (
    <span>{cs.variants.imageUnavailable}</span>
  ) : (
    <Image
      alt={alt}
      className={preview ? "sf-variant-preview__image" : "sf-variant-detail__image"}
      height={preview ? 160 : 400}
      onError={() => setFailed((current) => [...current, image])}
      src={image}
      unoptimized={needsMediaSession(image, market?.business)}
      width={preview ? 160 : 480}
    />
  );
};
