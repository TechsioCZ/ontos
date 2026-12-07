import Image from "next/image";

interface GalleryItem {
  alt: string;
  caption: string;
  src: string;
}

export const ContentGallery = ({ items }: { items: readonly GalleryItem[] }) => (
  <div className="sf-content-gallery">
    {items.map((item) => (
      <figure key={item.src}>
        <Image
          alt={item.alt}
          height={460}
          loading="lazy"
          sizes="(max-width: 760px) 100vw, 360px"
          src={item.src}
          width={720}
        />
        <figcaption>{item.caption}</figcaption>
      </figure>
    ))}
  </div>
);
