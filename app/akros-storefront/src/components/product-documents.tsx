import type { CatalogDocument } from "@/ontos/catalog-types";

/** Downloadable product documents set by staff in OntOS. */
export const ProductDocuments = ({
  documents,
  title,
}: {
  documents: CatalogDocument[];
  title: string;
}) => {
  if (!documents.length) {
    return null;
  }
  return (
    <section aria-labelledby="product-documents-title" className="sf-product-detail__documents">
      <h3 id="product-documents-title">{title}</h3>
      <ul>
        {documents.map((document) => (
          <li key={document.url}>
            <a href={document.url} rel="noopener" target="_blank">
              {document.label}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
};
