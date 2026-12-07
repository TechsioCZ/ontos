import type { Metadata } from "next";

import { getBrand } from "@/brand";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { StorefrontShell } from "@/components/storefront-shell";
import { contentLocale } from "@/content/locale";
import { getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { header } = await getDictionary();
  return { title: header.about };
};

const AboutPage = async () => {
  const [locale, { header }] = await Promise.all([contentLocale(), getDictionary()]);
  return (
    <StorefrontShell>
      <StorefrontBreadcrumbs items={[{ href: "/", label: header.home }, { label: header.about }]} />
      <article className="sf-content-page">{getBrand().pages.about[locale]}</article>
    </StorefrontShell>
  );
};

export default AboutPage;
