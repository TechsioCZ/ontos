import Image from "next/image";
import { needsMediaSession } from "@/ontos/media-path";
import StoreLink from "@/components/store-link";

import { categoryImage } from "@/lib/category-presentation";
import type { Dictionary } from "@/i18n";
import type { CatalogCategory } from "@/ontos/catalog-types";

/** The grid's first desktop row and first two phone rows: in view when the page opens. */
export const FIRST_VIEW_CATEGORIES = 4;

export const CategoryGrid = ({
  business,
  categories,
  dictionary,
}: {
  business?: boolean;
  categories: CatalogCategory[];
  /** The page's market dictionary (server component: no client context). */
  dictionary?: Dictionary;
}) => {
  if (categories.length === 0) {
    return null;
  }

  return (
    <div className="sf-category-grid">
      {categories.map((category, index) => {
        const image = categoryImage(category, dictionary);
        return (
          <StoreLink
            className="sf-category-card"
            href={`/kategorie/${category.slug}`}
            key={category.id}
          >
            {image && (
              <Image
                alt={image.alt}
                height={144}
                loading={index < FIRST_VIEW_CATEGORIES ? "eager" : "lazy"}
                sizes="(max-width: 430px) 50vw, (max-width: 1100px) 25vw, 180px"
                src={image.src}
                unoptimized={needsMediaSession(image.src, business)}
                width={180}
              />
            )}
            <strong>{category.name}</strong>
          </StoreLink>
        );
      })}
    </div>
  );
};
