import type { Metadata } from "next";
import Image from "next/image";
import type { ComponentProps } from "react";

import { ContactForm } from "@/components/contact-form";
import { ContentLink } from "@/components/content-link";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { getDictionary } from "@/ontos/active-market";
import { readProducts } from "@/ontos/catalog-server";
import { getBrand } from "@/brand";
import { branchText } from "@/brand/types";
import { contentLocale } from "@/content/locale";

export const generateMetadata = async (): Promise<Metadata> => {
  const { header } = await getDictionary();
  return { title: header.contacts };
};

const first = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value.at(0) : value;
/** `variantIds=a,b` (or repeated): unique, non-empty, bounded. */
const parseVariantIds = (value: string | string[] | undefined) => {
  const ids = new Set<string>();
  for (const part of Array.isArray(value) ? value : [value ?? ""]) {
    for (const chunk of part.split(",")) {
      const id = chunk.trim();
      if (id !== "") {
        ids.add(id);
      }
      if (ids.size === 50) {
        return [...ids];
      }
    }
  }
  return [...ids];
};

// Product questions name the product and the selected variants as OntOS has them now.
const readQuestionProduct = async (productId: string, variantIds: string[]) => {
  const withVariants = variantIds.length > 0;
  const { products } = await readProducts(
    withVariants
      ? { pageSize: 1, productIds: [productId], variantIds }
      : { pageSize: 1, productIds: [productId] },
    withVariants ? "full" : "card",
    true,
  );
  return products.find((item) => item.id === productId);
};

const ContactsPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ productId?: string | string[]; variantIds?: string | string[] }>;
}) => {
  const query = await searchParams;
  const productId = first(query.productId) ?? "";
  const variantIds = productId === "" ? [] : parseVariantIds(query.variantIds);
  const product = productId === "" ? undefined : await readQuestionProduct(productId, variantIds);
  const selectedIds = new Set(variantIds);
  const variants = product
    ? product.detail.variants.filter((variant) => selectedIds.has(variant.id))
    : [];
  const { contact, header } = await getDictionary();
  const defaultMessage = product
    ? [
        contact.productLine(product.name),
        contact.productCode(product.sku),
        ...variants.map((variant) => contact.variantLine(variant.sku, variant.label)),
        "",
        contact.question,
        "",
      ].join("\n")
    : undefined;
  const form: ComponentProps<typeof ContactForm> = {
    kind: productId === "" ? "CONTACT" : "PRODUCT_QUESTION",
  };
  if (defaultMessage !== undefined && defaultMessage !== "") {
    form.defaultMessage = defaultMessage;
  }
  if (productId !== "") {
    form.productId = productId;
  }
  if (product !== undefined) {
    form.productName = product.name;
  }
  const { branches } = getBrand().pages;
  const locale = await contentLocale();
  return (
    <StorefrontShell>
      <StorefrontBreadcrumbs
        items={[{ href: "/", label: header.home }, { label: header.contacts }]}
      />
      <article className="sf-content-page">
        <header className="sf-content-page__heading">
          <h1>{header.contacts}</h1>
          <nav aria-label={contact.page.anchorNavigation} className="sf-anchor-nav">
            {branches.map((branch) => (
              <ContentLink
                appearance="outline"
                className="block"
                href={`#${branch.id}`}
                key={branch.id}
                severity="secondary"
                size="sm"
              >
                {branch.city}
              </ContentLink>
            ))}
            <ContentLink
              appearance="outline"
              className="block"
              href="#primy-kontakt"
              severity="secondary"
              size="sm"
            >
              {contact.page.directContacts}
            </ContentLink>
          </nav>
        </header>

        {branches.map((branch) => (
          <section className="sf-branch" id={branch.id} key={branch.id}>
            <h2>{branchText(branch.title, locale)}</h2>
            <div className="sf-branch__body">
              {branch.mapSrc !== undefined && branch.mapSrc !== "" && (
                <Image
                  alt={contact.page.mapAlt(branch.city)}
                  height={420}
                  loading="lazy"
                  sizes="(max-width: 760px) 100vw, 520px"
                  src={branch.mapSrc}
                  width={760}
                />
              )}
              <address>
                <span>{branchText(branch.address, locale)}</span>
                {branch.details !== undefined && branch.details !== "" && (
                  <span>{branchText(branch.details, locale)}</span>
                )}
                {branch.phone !== undefined && branch.phone !== "" && (
                  <a href={`tel:+420${branch.phone.replaceAll(" ", "")}`}>
                    {contact.page.phone}: {branch.phone}
                  </a>
                )}
                {branch.email !== undefined && branch.email !== "" && (
                  <a href={`mailto:${branch.email}`}>
                    {contact.page.email}: {branch.email}
                  </a>
                )}
              </address>
            </div>
          </section>
        ))}

        <section className="sf-content-section" id="primy-kontakt">
          <h2>{contact.page.formTitle}</h2>
          <ContactForm
            key={`${product?.id ?? "general"}:${variants.map((item) => item.id).join(",")}`}
            {...form}
          />
        </section>
      </article>
    </StorefrontShell>
  );
};

export default ContactsPage;
