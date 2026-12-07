import type { Metadata } from "next";

import { getBrand } from "@/brand";
import { ContactForm } from "@/components/contact-form";
import { StorefrontShell } from "@/components/storefront-shell";
import { contentLocale } from "@/content/locale";
import { claimsCopy } from "@/content/pages";

export const generateMetadata = async (): Promise<Metadata> => ({
  title: claimsCopy[await contentLocale()].title,
});

const ClaimsPage = async () => {
  const copy = claimsCopy[await contentLocale()];
  return (
    <StorefrontShell>
      <article className="sf-content-page">
        <h1>{copy.title}</h1>
        <p>{copy.intro(getBrand().name)}</p>
        <ContactForm kind="COMPLAINT" />
      </article>
    </StorefrontShell>
  );
};

export default ClaimsPage;
